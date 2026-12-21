'use strict';

const path = require('node:path');
const { createTiming, STAGE } = require('./timing.cjs');
const { createScreenShare } = require('./screen-share.cjs');
const { createVoiceMedia, voiceError } = require('./voice-media.cjs');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const {
  DEFAULTS: PREFERENCE_DEFAULTS,
  DEFAULT_SHORTCUT_ATTEMPT,
  SHORTCUTS,
  readLiveAssistantPreferencesSync,
  writeLiveAssistantPreferences,
} = require('./preferences.cjs');
const { VOICE_FAILURE_TEXT, safeVoiceMessage } = require('../chat/voice-errors.cjs');
const SAFE_PROMPT_ERRORS = new Set([
  'Enter plain text (no slash commands, shell shortcuts or delegated input; max 10000 characters).',
  'Enter plain text (max 10000 characters).',
  'This chat is working on something else. Wait for it to settle before sending from Live.',
  'Wait for the current reply or OMP dialog to settle before sending another prompt.',
  'Wait for the OMP writer identity to be verified.',
  'Connect to OMP before sending a prompt.',
  'Connect to a verified OMP RPC v2 chat before using the Live assistant.',
  'OMP did not accept that prompt.',
  'This Live call is no longer active.',
  'OMP did not confirm the requested input action. Disconnecting without resubmitting.',
  'Enter plain text (no slash commands, shell shortcuts or delegated input; max 10000 characters).',
]);
function safePromptError(error, fallback) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (SAFE_PROMPT_ERRORS.has(message)) return message;
  if (error?.uncertain === true) return 'OMP may have accepted the message. Check the chat before retrying.';
  return fallback || 'OMP did not accept that message. Your draft was kept.';
}

const WINDOW_WIDTH = 410;
const BASE_HEIGHT = 68;
const NOTE_HEIGHT = 92;
const DICTATION_HEIGHT = 54;
const STATUS_HEIGHT = 38;
const DRAWER_HEIGHT = 262;
const MAX_WINDOW_HEIGHT = 560;
const PILL_INSET = 20;
const MAX_HISTORY = 40;
const MAX_TEXT = 8192;
const MAX_DRAFT = 10000;
const MAX_CAPTIONS = 20;
const DICTATION_CAP_SECONDS = 120;
const LIVE_PHASES = new Set(['connecting', 'listening', 'working', 'speaking', 'muted', 'error']);
const COMPUTER_STATES = new Set(['off', 'unavailable', 'ready', 'observing', 'controlling', 'stopped']);

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function cleanText(value, limit = MAX_TEXT) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .slice(0, limit);
}
function cleanLine(value, limit = 240) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function clamp(value, low, high) {
  return Math.min(Math.max(value, low), high);
}
function modelLabel(writer) {
  const model = writer?.model;
  if (!model || typeof model.provider !== 'string' || typeof model.id !== 'string') return '';
  return cleanLine(`${model.provider}/${model.id}`, 120);
}

function createCallHost(options = {}) {
  const BrowserWindow = options.BrowserWindow;
  const ipcMain = options.ipcMain;
  const screen = options.screen;
  const dialog = options.dialog || null;
  const inkHost = options.inkHost || null;
  const globalShortcut = options.globalShortcut || null;
  const env = options.env || process.env;
  const mainPageUrl = typeof options.mainPageUrl === 'string' ? options.mainPageUrl : '';
  const userDataDir = typeof options.userDataDir === 'string' && path.isAbsolute(options.userDataDir) ?
    options.userDataDir : null;
  const page = path.join(__dirname, 'renderer', 'index.html');
  const preload = path.join(__dirname, 'call-preload.cjs');
  const callPageUrl = pathToFileURL(page).href;

  if (typeof BrowserWindow !== 'function') throw new TypeError('BrowserWindow is required for the Live assistant.');
  if (!ipcMain || typeof ipcMain.handle !== 'function') throw new TypeError('ipcMain is required for the Live assistant.');
  if (!screen || typeof screen.getPrimaryDisplay !== 'function') throw new TypeError('screen is required for the Live assistant.');

  let preferences = userDataDir ? readLiveAssistantPreferencesSync(userDataDir)
    : { useXwayland: PREFERENCE_DEFAULTS.useXwayland };
  let currentShortcut = null;
  let currentShortcutRegistered = false;
  let emergencyShortcutRegistered = false;
  let shortcutMessage = '';
  let emergencyMessage = '';

  const state = {
    open: false, folded: false, expanded: false, starting: false, sending: false, ending: false,
    voice: { active: false, phase: 'idle', muted: false, error: '' },
    voiceService: 'omp', usage: null, voiceReview: '',
    dictation: { active: false, state: 'idle', captureId: '', preview: '', error: '', startedAt: 0 },
    levels: { input: 0, output: 0, at: 0 },
    activity: null,
    computer: { state: 'off', label: '', diagnostic: '' },
    computerReady: false,
    pendingApproval: false,
    busy: false, sendMode: 'send', uncertain: false, taskModel: '',
    note: null, captions: [], history: [], turnStatus: '',
    shortcut: { choice: 'off', registered: false, unavailable: false, message: '', choices: [...SHORTCUTS] },
    emergencyStop: { registered: false, message: '' },
  };

  let win = null;
  let bound = null;
  let callId = '';
  let callEpoch = 0;
  let timing = null;
  let changingModel = false;
  let voiceStart;
  let teardownTask;
  let closeDuringTeardown = false;
  let destroying = false;
  let suppressLiveEnd = false;
  let dictationConfirming = false;
  let snapTimer = null;
  let suppressMoveUntil = 0;
  let closedHost = false;
  let lastSummary = '';
  let displayListenersAttached = false;
  const cancelledDictations = new Set();
  const finalizedDictations = new Set();
  const ipcHandlers = new Map();
  const voiceMedia = createVoiceMedia({
    MessageChannelMain: options.MessageChannelMain, connect: options.geminiConnection,
    current: run => still(run.identity.epoch, run.writer) && windowVisible() && !state.ending &&
      win === run.window && win.webContents.mainFrame?.url === callPageUrl && !run.writer.failure &&
      !run.writer.stopping && !run.writer.closed && !run.writer.proposed &&
      run.writer.target?.id === run.identity.sessionId && run.writer.model?.provider === run.identity.provider &&
      run.writer.model.id === run.identity.modelId,
    event: queueGeminiEvent,
    levels: (input, output) => {
      state.levels = { input, output, at: Date.now() };
      // State snapshots are not part of the PCM transport.
      if (Date.now() - lastGeminiLevels >= 100) { lastGeminiLevels = Date.now(); pushLevels(); }
    },
    timing: stage => timing?.mark(STAGE[stage]),
    failure: message => { if (!state.ending) void teardownCall({ keepOpen: true, reason: 'gemini-error', stopVoice: false, error: message }); },
    refresh: () => screenShare.forceFrame(),
  });
  let lastGeminiLevels = 0;
  const screenShare = createScreenShare({
    desktopCapturer: options.desktopCapturer, MessageChannelMain: options.MessageChannelMain,
    dialog, screen, window: () => win,
    allowAudio: voiceMedia.allowAudio,
    google: () => {
      const run = voiceMedia.active();
      return run?.ready && voiceMedia.isCurrent(run) ? run.client : null;
    },
    attachShare: voiceMedia.attachShare,
    scope: writer => {
      if (!owns(writer) || !writer.model?.provider || !writer.model?.id) return null;
      return { sessionId: bound.sessionId, provider: writer.model.provider, modelId: writer.model.id };
    },
    current: (writer, scope, target) => visibleFor(writer) && mainDocumentTrusted() && target === win &&
      win.webContents.mainFrame?.url === callPageUrl && !state.ending && !writer.checking &&
      !writer.failure && !writer.stopping && !writer.closed && writer.verifiedRevision === writer.revision &&
      writer.target?.id === scope.sessionId && writer.model?.provider === scope.provider && writer.model.id === scope.modelId,
    paused: () => state.busy || state.pendingApproval || state.sending || state.uncertain || changingModel ||
      Boolean(bound?.writer.activeTurn || bound?.writer.dialogWaiting),
    update: () => pushUpdate(),
    timing: (stage, duration) => timing?.mark(STAGE[stage], duration),
  });

  function resetRuntimeState() {
    const shortcut = state.shortcut;
    const emergencyStop = state.emergencyStop;
    Object.assign(state, {
      open: false, folded: false, expanded: false, starting: false, sending: false, ending: false,
      voice: { active: false, phase: 'idle', muted: false, error: '' },
      voiceService: 'omp', usage: null, voiceReview: '',
      dictation: { active: false, state: 'idle', captureId: '', preview: '', error: '', startedAt: 0 },
      levels: { input: 0, output: 0, at: 0 },
      activity: null,
      computer: { state: 'off', label: '', diagnostic: '' },
      computerReady: false,
      pendingApproval: false,
      busy: false, sendMode: 'send', uncertain: false, taskModel: '',
      note: null, captions: [], history: [], turnStatus: '',
      shortcut, emergencyStop,
    });
  }

  function windowAlive() {
    return Boolean(win && !win.isDestroyed?.() && win.webContents && !win.webContents.isDestroyed?.());
  }
  function windowVisible() {
    if (!windowAlive()) return false;
    try { return win.isVisible() === true && win.isMinimized?.() !== true; } catch { return false; }
  }
  function safeCurrent() {
    if (!bound || typeof bound.current !== 'function') return false;
    try { return bound.current() === true; } catch { return false; }
  }
  function mainDocumentTrusted() {
    if (!bound || !bound.contents || bound.contents.isDestroyed?.()) return false;
    if (mainPageUrl) {
      const frame = bound.contents.mainFrame;
      if (!frame || frame.url !== mainPageUrl) return false;
    }
    return true;
  }
  function bindingValid(binding) {
    if (!plain(binding) || !binding.writer || typeof binding.current !== 'function' || !binding.contents) return false;
    if (!Number.isSafeInteger(binding.generation) || binding.generation < 0) return false;
    if (typeof binding.sessionId !== 'string' || !binding.sessionId.trim() || binding.sessionId.length > 256) return false;
    if (typeof binding.abort !== 'function' && typeof binding.showMain !== 'function') return false;
    if (binding.contents.isDestroyed?.()) return false;
    if (mainPageUrl) {
      const frame = binding.contents.mainFrame;
      if (!frame || frame.url !== mainPageUrl) return false;
    }
    try { if (binding.current() !== true) return false; } catch { return false; }
    return true;
  }
  function still(epoch, writer) {
    return state.open && callEpoch === epoch && bound && bound.writer === writer &&
      mainDocumentTrusted() && safeCurrent() && windowAlive();
  }
  function stale() {
    return { status: 'stale', message: 'The active OMP chat or Live call changed. Reopen the Live assistant.' };
  }
  function summary() {
    return {
      open: Boolean(state.open && windowAlive()),
      active: Boolean(state.open && windowAlive()),
      folded: state.folded,
      voiceActive: state.voice.active,
      ending: state.ending,
      phase: state.voice.phase,
      muted: state.voice.muted,
      dictationActive: state.dictation.active,
      busy: state.busy,
      sendMode: state.sendMode,
      uncertain: state.uncertain,
      error: state.voice.error || state.dictation.error || '',
      activity: Boolean(state.activity),
      computerState: state.computer.state,
      emergencyStopRegistered: emergencyShortcutRegistered,
      shortcut: state.shortcut.choice,
      shortcutRegistered: state.shortcut.registered,
    };
  }
  function notifyState() {
    const next = summary();
    const json = JSON.stringify(next);
    if (json !== lastSummary) {
      lastSummary = json;
      try { options.onCallState?.(next); } catch { /* tray/workspace updates are best-effort */ }
    }
  }
  function publicState(includeHistory = false) {
    const now = Date.now();
    return {
      open: Boolean(state.open && windowAlive()),
      folded: state.folded,
      expanded: state.expanded,
      starting: state.starting,
      sending: state.sending,
      ending: state.ending,
      voice: { ...state.voice },
      voiceService: state.voiceService,
      preferredVoiceService: preferences.preferredVoiceService === 'gemini' ? 'gemini' : 'omp',
      geminiAvailable: Boolean(options.geminiConnection),
      usage: state.usage,
      voiceReview: state.voiceReview,
      dictation: {
        active: state.dictation.active ? true : false,
        state: state.dictation.state,
        captureId: state.dictation.captureId,
        preview: state.dictation.preview,
        error: state.dictation.error,
        startedAt: state.dictation.startedAt,
        elapsedMs: state.dictation.active && state.dictation.startedAt ? Math.max(0, now - state.dictation.startedAt) : 0,
        capSeconds: DICTATION_CAP_SECONDS,
      },
      levels: { ...state.levels },
      activity: state.activity ? { ...state.activity } : null,
      computer: { ...state.computer },
      computerReady: state.computerReady,
      pendingApproval: state.pendingApproval,
      busy: state.busy,
      sendMode: state.sendMode,
      uncertain: state.uncertain,
      taskModel: state.taskModel,
      screenShare: { ...screenShare.state },
      note: state.note ? { ...state.note } : null,
      captions: state.captions.map(caption => ({ ...caption })),
      turnStatus: state.turnStatus,
      ...(includeHistory ? { history: state.history.map(entry => ({ ...entry })) } : {}),
      shortcut: { ...state.shortcut },
      emergencyStop: { ...state.emergencyStop },
      useXwayland: preferences.useXwayland === true,
      platform: {
        linux: process.platform === 'linux',
        wayland: Boolean(env.WAYLAND_DISPLAY || String(env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'),
        display: Boolean(env.DISPLAY),
        xwaylandCommand: 'omp-desktop --ozone-platform=x11',
      },
      maxDraftLength: MAX_DRAFT,
    };
  }
  function pushLevels() {
    if (!windowAlive()) return;
    try {
      win.webContents.send('omp-call:update', { levels: { ...state.levels } });
    } catch { /* renderer delivery is best-effort */ }
  }
  function pushUpdate(extra) {
    resizeCallHeight();
    screenShare.layout();
    notifyState();
    if (!windowAlive()) return;
    try {
      win.webContents.send('omp-call:update', {
        ...publicState(false),
        ...(extra && typeof extra === 'object' ? extra : {}),
      });
    } catch { /* renderer delivery is best-effort */ }
  }

  function getDisplayFor(rect) {
    try {
      if (typeof screen.getDisplayMatching === 'function') {
        const found = screen.getDisplayMatching(rect);
        if (found?.workArea) return found;
      }
      if (typeof screen.getDisplayNearestPoint === 'function') {
        const found = screen.getDisplayNearestPoint({ x: rect.x + Math.floor(rect.width / 2), y: rect.y + Math.floor(rect.height / 2) });
        if (found?.workArea) return found;
      }
    } catch { /* fall through */ }
    return screen.getPrimaryDisplay();
  }
  function clampRect(rect, display = getDisplayFor(rect)) {
    const workArea = display.workArea;
    const width = Math.min(rect.width, workArea.width);
    const height = Math.min(rect.height, workArea.height);
    const x = clamp(rect.x, workArea.x, Math.max(workArea.x, workArea.x + workArea.width - width));
    const y = clamp(rect.y, workArea.y, Math.max(workArea.y, workArea.y + workArea.height - height));
    return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }
  function desiredHeight() {
    let height = BASE_HEIGHT + 48; // Always reserve the lifecycle/status line, including renderer refusals.
    if (state.note && state.note.text) height += NOTE_HEIGHT;
    if (state.dictation && state.dictation.active) height += DICTATION_HEIGHT;

    if (screenShare.state.phase !== 'idle' || screenShare.state.message) height += STATUS_HEIGHT;
    if (screenShare.state.note) height += NOTE_HEIGHT;
    if (state.expanded) height += DRAWER_HEIGHT + 100;
    return Math.min(MAX_WINDOW_HEIGHT, height);
  }
  function applyBounds(rect) {
    if (!windowAlive()) return;
    suppressMoveUntil = Date.now() + 250;
    try { win.setBounds(rect); } catch { /* ignore */ }
  }
  function resizeCallHeight() {
    if (!windowAlive() || !state.open) return;
    let bounds;
    try { bounds = win.getBounds(); } catch { return; }
    const display = getDisplayFor(bounds);
    const height = desiredHeight();
    const next = clampRect({ x: bounds.x, y: bounds.y, width: widthForDisplay(display), height }, display);
    if (next.height !== bounds.height || next.width !== bounds.width) applyBounds(next);
  }
  function widthForDisplay(display) {
    return Math.min(WINDOW_WIDTH, display.workArea.width);
  }
  function initialBounds() {
    const display = screen.getPrimaryDisplay();
    const workArea = display.workArea;
    const width = widthForDisplay(display);
    const x = workArea.x + Math.round((workArea.width - width) / 2);
    const y = workArea.y + PILL_INSET;
    return clampRect({ x, y, width, height: BASE_HEIGHT }, display);
  }
  function snapToAnchor() {
    if (!state.open || !windowAlive()) return;
    let bounds;
    try { bounds = win.getBounds(); } catch { return; }
    const display = getDisplayFor(bounds);
    const workArea = display.workArea;
    const width = bounds.width, height = bounds.height;
    const inset = Math.min(PILL_INSET, Math.max(0, Math.floor((workArea.width - width) / 4)));
    const anchors = [
      workArea.x + inset,
      workArea.x + Math.round((workArea.width - width) / 2),
      workArea.x + workArea.width - width - inset,
    ];
    const x = anchors.reduce((best, candidate) => Math.abs(candidate - bounds.x) < Math.abs(best - bounds.x) ? candidate : best, anchors[0]);
    const y = clamp(workArea.y + PILL_INSET, workArea.y, Math.max(workArea.y, workArea.y + workArea.height - height));
    const next = clampRect({ x, y, width, height }, display);
    if (next.x !== bounds.x || next.y !== bounds.y) applyBounds(next);
  }
  function clampCallWindow() {
    if (!windowAlive()) return;
    let bounds;
    try { bounds = win.getBounds(); } catch { return; }
    const next = clampRect(bounds, getDisplayFor(bounds));
    if (next.x !== bounds.x || next.y !== bounds.y || next.width !== bounds.width || next.height !== bounds.height) {
      applyBounds(next);
    }
    try { inkHost?.clear?.(); } catch { /* display change clears ink */ }
  }
  function displayChanged() {
    if (screenShare.active()) screenShare.stop('Display layout changed.');
    clampCallWindow();
  }
  function attachDisplayListeners() {
    if (displayListenersAttached || typeof screen.on !== 'function') return;
    displayListenersAttached = true;
    screen.on('display-added', displayChanged);
    screen.on('display-removed', displayChanged);
    screen.on('display-metrics-changed', displayChanged);
  }
  function detachDisplayListeners() {
    if (!displayListenersAttached || typeof screen.removeListener !== 'function') return;
    screen.removeListener('display-added', displayChanged);
    screen.removeListener('display-removed', displayChanged);
    screen.removeListener('display-metrics-changed', displayChanged);
    displayListenersAttached = false;
  }

  function keepOnTop() {
    if (!windowAlive()) return;
    try { win.setAlwaysOnTop?.(true, 'screen-saver'); } catch { /* ignore */ }
    try { win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
  }

  function trustedWindowEvent(event, arity, args) {
    if (!windowAlive()) return false;
    if (!event || event.sender !== win.webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame !== win.webContents.mainFrame || frame.url !== callPageUrl) return false;
    if (args.length !== arity) return false;
    return true;
  }
  function callWindowTrusted() {
    if (!state.open || !windowAlive() || !bound) return false;
    if (!mainDocumentTrusted() || !safeCurrent()) {
      void closeCall('stale');
      return false;
    }
    return true;
  }
  function registerHandler(method, arity, handler) {
    const channel = `omp-call:${method}`;
    const fn = async (event, ...args) => {
      if (!trustedWindowEvent(event, arity, args)) {
        return method === 'state' ? { open: false, unavailable: true } : { status: 'unavailable', message: 'This Live assistant call is no longer active.' };
      }
      if (closedHost) return { status: 'unavailable', message: 'The Live assistant is shutting down.' };
      if (!state.open) return { status: 'unavailable', message: 'This Live assistant call has ended. Reopen it from OMP.' };
      if (method !== 'state' && !callWindowTrusted()) {
        return method === 'state' ? { open: false, unavailable: true } : stale();
      }
      if (method === 'state' && (!mainDocumentTrusted() || !safeCurrent())) return { open: false, unavailable: true };
      if (changingModel && ['start', 'start-gemini', 'send', 'dictate', 'prepare-screen'].includes(method))
        return { status: 'busy', message: 'Wait for the model change to finish.' };
      return handler(...args);
    };
    ipcHandlers.set(channel, fn);
    ipcMain.handle(channel, fn);
  }
  function removeHandlers() {
    for (const [channel] of ipcHandlers) {
      try { ipcMain.removeHandler?.(channel); } catch { /* ignore */ }
    }
    ipcHandlers.clear();
  }

  async function confirm(optionsForDialog) {
    if (!dialog || typeof dialog.showMessageBox !== 'function') return 0;
    const parent = windowAlive() ? win : undefined;
    try {
      const result = parent ? await dialog.showMessageBox(parent, optionsForDialog)
        : await dialog.showMessageBox(optionsForDialog);
      return result?.response === 1 ? 1 : 0;
    } catch { return 0; }
  }

  function markDictationCancelled(captureId) {
    if (!captureId) return;
    cancelledDictations.add(captureId);
    while (cancelledDictations.size > 64) cancelledDictations.delete(cancelledDictations.values().next().value);
  }
  function clearDictation(error = '') {
    state.dictation = { active: false, state: 'idle', captureId: '', preview: '', error: cleanLine(error, 400), startedAt: 0 };
  }
  function finalizeDictation(captureId, text) {
    if (!captureId || finalizedDictations.has(captureId)) return false;
    finalizedDictations.add(captureId);
    while (finalizedDictations.size > 64) finalizedDictations.delete(finalizedDictations.values().next().value);
    return Boolean(text && text.trim());
  }

  function addHistoryEntry(entry, { note = true } = {}) {
    if (!entry || !entry.id) return;
    const text = cleanText(entry.text || '', MAX_TEXT);
    const existing = state.history.findIndex(item => item.id === entry.id);
    const normalized = {
      id: entry.id,
      role: entry.role,
      text,
      final: entry.final !== false,
      at: Number.isFinite(entry.at) && entry.at > 0 ? entry.at : Date.now(),
    };
    if (existing >= 0) {
      if (state.history[existing].final && !normalized.final) return;
      state.history[existing] = normalized;
    } else {
      state.history.push(normalized);
      while (state.history.length > MAX_HISTORY) state.history.shift();
    }
    if (note && (text || entry.final === false)) {
      state.note = { role: normalized.role, text: normalized.text, final: normalized.final, at: normalized.at };
    }
  }
  function appendHistoryDelta(messageId, delta, at) {
    const id = `assistant:${messageId}`;
    const text = cleanText(delta || '', MAX_TEXT);
    if (!text) return;
    let entry = state.history.find(item => item.id === id);
    if (!entry) {
      entry = { id, role: 'assistant', text: '', final: false, at: Date.now() };
      state.history.push(entry);
      while (state.history.length > MAX_HISTORY) state.history.shift();
    }
    if (entry.final) return;
    entry.text = (entry.text + text).slice(0, MAX_TEXT);
    entry.at = Date.now();
    state.note = { role: 'assistant', text: entry.text, final: false, at: entry.at };
  }
  function finalizeHistoryMessage(messageId, text, at) {
    const id = `assistant:${messageId}`;
    const existing = state.history.findIndex(item => item.id === id);
    const clean = cleanText(text || '', MAX_TEXT);
    if (!clean && existing >= 0) {
      state.history.splice(existing, 1);
      const last = state.history[state.history.length - 1];
      state.note = last ? { role: last.role, text: last.text, final: last.final, at: last.at } : null;
      return;
    }
    if (!clean && existing < 0) return;
    addHistoryEntry({ id, role: 'assistant', text: clean, final: true, at: Number.isFinite(at) ? at : Date.now() });
  }

  function refreshTurnFlags(writer, update) {
    if (update?.kind === 'turn-active') state.busy = true;
    if ((update?.kind === 'result' && update.settled === true) || update?.kind === 'settled') state.busy = false;
    if (update?.kind === 'queue-ready') { state.busy = false; state.uncertain = false; }
    if (update?.kind === 'identity') state.uncertain = false;
    if (Object.hasOwn(writer || {}, 'activeTurn')) {
      const turn = writer.activeTurn;
      const owned = Boolean(turn && (turn.callId === callId || Boolean(turn.liveEpoch)));
      const canSteer = Boolean(owned && !turn.quiescent && !turn.aborting && !(turn.pendingAdmissions > 0));
      state.busy = Boolean(turn && !turn.quiescent);
      state.sendMode = canSteer ? 'steer' : (turn && !owned ? 'blocked' : 'send');
    }
    const model = modelLabel(writer);
    if (model) state.taskModel = model;
  }

  function voice(writer, frame) {
    if (!state.open || !bound || bound.writer !== writer || !windowAlive() || !plain(frame) || typeof frame.type !== 'string') return;
    if (!mainDocumentTrusted() || !safeCurrent()) { void closeCall('stale'); return; }
    if (state.voiceService === 'gemini' && frame.type.startsWith('live_')) return;
    if (frame.type === 'live_phase') {
      if (!LIVE_PHASES.has(frame.phase)) return;
      state.voice.phase = frame.phase;
      if (frame.phase === 'muted') state.voice.muted = true;
      else if (['listening', 'working', 'speaking'].includes(frame.phase)) {
        state.voice.active = true;
        state.voice.muted = false;
        state.voice.error = '';
      } else if (frame.phase === 'connecting') {
        state.voice.active = false;
        state.voice.error = '';
      } else if (frame.phase === 'error') {
        state.voice.error = state.voice.error || 'Live voice reported an error.';
      }
      pushUpdate();
      return;
    }
    if (frame.type === 'live_levels') {
      if (!finite(frame.input) || !finite(frame.output)) return;
      if (frame.output > 0 && state.levels.output === 0) timing?.mark(STAGE.outputLevel);
      state.levels = { input: clamp(frame.input, 0, 1), output: clamp(frame.output, 0, 1), at: Date.now() };
      pushLevels();
      return;
    }
    if (frame.type === 'live_transcript') {
      if (!['user', 'assistant'].includes(frame.role) || !Number.isSafeInteger(frame.turn) ||
          frame.turn < 0 || typeof frame.text !== 'string' || typeof frame.final !== 'boolean') return;
      const entry = { role: frame.role, turn: frame.turn, text: cleanText(frame.text, MAX_TEXT), final: frame.final };
      const index = state.captions.findIndex(caption => caption.role === entry.role && caption.turn === entry.turn);
      if (index >= 0) {
        if (state.captions[index].final && !entry.final) return;
        state.captions[index] = entry;
      } else {
        state.captions.push(entry);
        while (state.captions.length > MAX_CAPTIONS) state.captions.shift();
      }
      if (entry.final) {
        if (entry.role === 'user') timing?.mark(STAGE.speechEnd);
        addHistoryEntry({
          id: `spoken:${entry.role}:${entry.turn}`, role: `spoken-${entry.role}`,
          text: entry.text, final: true, at: Date.now(),
        }, { note: false });
      }
      pushUpdate();
      return;
    }
    if (frame.type === 'live_end') {
      if (state.ending || suppressLiveEnd) return;
      const rawError = typeof frame.error === 'string' ? frame.error : '';
      const error = rawError ? safeVoiceMessage('live_start', rawError, VOICE_FAILURE_TEXT.unknownLive) : '';
      state.voice.active = false;
      state.voice.phase = error ? 'error' : 'idle';
      if (error) state.voice.error = error;
      state.levels = { input: 0, output: 0, at: 0 };
      state.activity = null;
      state.pendingApproval = false;
      pushUpdate();
      void teardownCall({ keepOpen: true, reason: 'live-end', stopVoice: false, error });
      return;
    }
    if (frame.type === 'dictation_state') {
      if (!state.dictation.active || frame.captureId !== state.dictation.captureId) return;
      if (!['starting', 'recording', 'transcribing'].includes(frame.state)) return;
      state.dictation.state = frame.state;
      pushUpdate();
      return;
    }
    if (frame.type === 'dictation_transcript') {
      if (!state.dictation.active || frame.captureId !== state.dictation.captureId || typeof frame.text !== 'string') return;
      state.dictation.preview = cleanText(frame.text, MAX_TEXT);
      pushUpdate();
      return;
    }
    if (frame.type === 'dictation_end') {
      if (!state.dictation.active || frame.captureId !== state.dictation.captureId || typeof frame.text !== 'string') return;
      const captureId = frame.captureId;
      const text = cleanText(frame.text, MAX_TEXT);
      const rawError = typeof frame.error === 'string' ? frame.error : '';
      const error = rawError ? safeVoiceMessage('dictation_start', rawError, VOICE_FAILURE_TEXT.unknownDictation) : '';
      const cancelled = cancelledDictations.has(captureId);
      clearDictation(error);
      let append = null;
      if (!cancelled && !error && finalizeDictation(captureId, text)) append = { id: captureId, text };
      pushUpdate(append ? { append } : undefined);
    }
  }

  function turn(writer, update) {
    if (!state.open || !bound || bound.writer !== writer || !windowAlive() || !plain(update) || typeof update.kind !== 'string') return;
    if (!mainDocumentTrusted() || !safeCurrent()) { void closeCall('stale'); return; }
    const run = voiceMedia.active();
    if (run && !voiceMedia.isCurrent(run)) { void closeCall('stale'); return; }
    if (run?.delegation) forwardGeminiTurn(run, writer, update);
    let changed = false;
    const at = Number.isFinite(update.at) && update.at > 0 ? update.at : Date.now();
    if (update.kind === 'dialog-waiting') {
      if (state.pendingApproval !== (update.waiting === true))
        timing?.mark(update.waiting === true ? STAGE.approvalStart : STAGE.approvalEnd);
      state.pendingApproval = update.waiting === true;
      changed = true;
    } else if (update.kind === 'live-delegation') {
      timing?.mark(STAGE.delegation);
      const id = `live:${typeof update.messageId === 'string' ? update.messageId.slice(0, 256) : randomUUID()}`;
      addHistoryEntry({ id, role: 'live-request', text: cleanText(update.text || '', MAX_TEXT), final: true, at }, { note: true });
      changed = true;
    } else if (update.kind === 'user') {
      const id = `user:${typeof update.messageId === 'string' ? update.messageId.slice(0, 256) : randomUUID()}`;
      addHistoryEntry({ id, role: 'user', text: cleanText(update.text || '', MAX_TEXT), final: true, at }, { note: true });
      changed = true;
    } else if (update.kind === 'delta') {
      if (typeof update.messageId === 'string' && update.messageId && typeof update.text === 'string') {
        appendHistoryDelta(update.messageId.slice(0, 256), update.text, at);
        changed = true;
      }
    } else if (update.kind === 'message') {
      if (typeof update.messageId === 'string' && update.messageId) {
        finalizeHistoryMessage(update.messageId.slice(0, 256), update.text, at);
        changed = true;
      }
    } else if (update.kind === 'result' || update.kind === 'settled') {
      if (update.kind === 'settled' || update.settled === true) timing?.mark(STAGE.settled);
      if (update.status === 'completed') state.turnStatus = update.settled ? 'Completed' : 'Working';
      else if (update.status === 'aborted' || update.status === 'interrupted') state.turnStatus = 'Stopped';
      else if (update.status === 'error') state.turnStatus = cleanLine(update.errorHint || 'Task failed. Check OMP.', 300);
      else state.turnStatus = '';
      changed = true;
    } else if (update.kind === 'error') {
      state.turnStatus = cleanLine(update.message || 'OMP stopped this task.', 300);
      state.pendingApproval = false;
      changed = true;
    } else if (update.kind === 'turn-active') {
      state.turnStatus = 'Working';
      changed = true;
    } else if (update.kind === 'identity') {
      changed = true;
    } else if (update.kind === 'queue-ready' || update.kind === 'admitted') {
      if (update.kind === 'admitted') timing?.mark(STAGE.admission);
      changed = false;
    }
    const previousFlags = `${state.busy}|${state.sendMode}|${state.uncertain}|${state.taskModel}|${state.pendingApproval}`;
    refreshTurnFlags(writer, update);
    const nextFlags = `${state.busy}|${state.sendMode}|${state.uncertain}|${state.taskModel}|${state.pendingApproval}`;
    screenShare.refresh();
    if (changed || previousFlags !== nextFlags) pushUpdate();
  }

  function computer(writer, update) {
    if (!state.open || !bound || bound.writer !== writer || !windowAlive() || !plain(update)) return;
    if (!mainDocumentTrusted() || !safeCurrent()) { void closeCall('stale'); return; }
    let changed = false;
    if (typeof update.pendingApproval === 'boolean') {
      state.pendingApproval = update.pendingApproval;
      changed = true;
    }
    if (typeof update.state === 'string' && COMPUTER_STATES.has(update.state)) {
      state.computer = {
        state: update.state,
        label: cleanLine(update.actionLabel || update.label || '', 80),
        diagnostic: cleanLine(update.diagnostic || '', 240),
      };
      state.computerReady = ['ready', 'observing', 'controlling'].includes(update.state);
      if (!state.activity && ['off', 'unavailable', 'stopped'].includes(update.state)) state.pendingApproval = false;
      changed = true;
    }
    if (typeof update.active === 'boolean') {
      if (!update.active) screenShare.forceFrame();
      const id = cleanLine(update.callId || '', 128);
      if (update.active) {
        state.activity = { callId: id, action: cleanLine(update.action || '', 64), label: cleanLine(update.label || '', 80), at: Date.now() };
        state.pendingApproval = false;
      } else if (!state.activity || state.activity.callId === id) {
        state.activity = null;
      }
      changed = true;
    }
    if (typeof update.enabled === 'boolean' || typeof update.instrumented === 'boolean') {
      if (update.enabled === false || update.instrumented === false) state.computerReady = false;
      changed = true;
    }
    screenShare.refresh();
    if (changed) pushUpdate();
  }

  async function stopCallWork(reason = 'stop', delegatedStop = false) {
    if (!state.open || !bound) return { status: 'idle' };
    timing?.mark(STAGE.stop);
    const run = voiceMedia.active();
    if (!delegatedStop && run?.delegation) {
      run.delegation.turn({ kind: 'takeover' });
      run.delegation.reset();
    }
    if (run) {
      run.suppressOutput = true;
      voiceMedia.flush(run);
    }
    state.voiceReview = '';
    if (screenShare.active() && screenShare.state.mode !== 'gemini') screenShare.stop();
    const epoch = callEpoch, writer = bound.writer, currentBound = bound;
    try { inkHost?.clear?.(); } catch { /* best-effort */ }
    state.activity = null;
    state.pendingApproval = false;
    let result = { status: 'idle' };
    if (typeof currentBound.abort === 'function') {
      try { result = await currentBound.abort(callId, reason); }
      catch { result = { status: 'error', message: 'OMP could not stop the call-owned work.' }; }
    } else if (currentBound.computerWriter) {
      try { currentBound.computerWriter.revokeSessionConsent?.('The Live assistant stopped computer use.'); } catch { /* ignore */ }
      try { await currentBound.computerWriter.release?.(); } catch { /* ignore */ }
    }
    if (!still(epoch, writer)) return stale();
    state.activity = null;
    state.pendingApproval = false;
    pushUpdate();
    return plain(result) ? result : { status: 'idle' };
  }

  function teardownCall(options = {}) {
    if (teardownTask) {
      if (!options.keepOpen) closeDuringTeardown = true;
      return teardownTask;
    }
    closeDuringTeardown = false;
    // A deferred body leaves the latch installed before any callbacks run.
    state.ending = Boolean(state.open || bound);
    voiceStart = undefined;
    teardownTask = Promise.resolve().then(() => finishTeardown(options)).finally(() => { teardownTask = undefined; });
    return teardownTask;
  }

  async function finishTeardown({ keepOpen = false, reason = 'ended', stopVoice = true, stopWork = true, error = '' } = {}) {
    const currentWin = win, currentBound = bound, epoch = callEpoch;
    if (!state.open && !currentBound) return { status: 'idle' };
    state.ending = true;
    voiceStart = undefined;
    screenShare.stop();
    const google = voiceMedia.active();
    google?.delegation?.reset();
    voiceMedia.stop();
    suppressLiveEnd = stopVoice || reason === 'live-end' || reason === 'closed' || reason === 'invalidated' || reason === 'replaced';
    clearTimeout(snapTimer);
    snapTimer = null;
    state.activity = null;
    state.pendingApproval = false;
    if (state.dictation.active && state.dictation.captureId) markDictationCancelled(state.dictation.captureId);
    const pendingDictation = state.dictation.captureId;
    clearDictation();
    try { inkHost?.clear?.(); } catch { /* best-effort */ }
    const writer = currentBound?.writer;
    const jobs = [];
    if (stopWork && typeof currentBound?.abort === 'function') {
      jobs.push(Promise.resolve().then(() => currentBound.abort(callId, reason)).catch(() => null));
    } else if (stopWork && currentBound?.computerWriter) {
      jobs.push(Promise.resolve().then(async () => {
        try { currentBound.computerWriter.revokeSessionConsent?.('The Live assistant ended.'); } catch { /* ignore */ }
        try { await currentBound.computerWriter.release?.(); } catch { /* ignore */ }
        return null;
      }).catch(() => null));
    }
    if (pendingDictation && writer && typeof writer.stopDictation === 'function') {
      jobs.push(Promise.resolve().then(() => writer.stopDictation()).catch(() => null));
    }
    if (stopVoice && !google && state.voiceService !== 'gemini' && writer && typeof writer.stopLive === 'function') {
      jobs.push(Promise.resolve().then(() => writer.stopLive()).catch(() => null));
    }
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise(resolve => { const timer = setTimeout(resolve, 2500); timer.unref?.(); }),
    ]);
    keepOpen = keepOpen && !closeDuringTeardown;
    resetRuntimeState();
    state.open = keepOpen && epoch === callEpoch;
    if (state.open) state.taskModel = modelLabel(currentBound?.writer);
    state.ending = false;
    if (error) { state.voice.phase = 'error'; state.voice.error = cleanLine(error, 400); }
    if (!keepOpen) {
      if (currentWin && !currentWin.isDestroyed?.()) {
        destroying = true;
        try { currentWin.destroy?.(); } catch { try { currentWin.close?.(); } catch { /* ignore */ } }
        destroying = false;
      }
      if (win === currentWin) win = null;
      bound = null;
      callId = '';
      state.open = false;
      unregisterEmergency();
      callEpoch += 1;
    } else if (epoch === callEpoch) {
      pushUpdate();
    }
    notifyState();
    return { status: keepOpen ? 'ended' : 'closed' };
  }

  async function closeCall(reason = 'closed') {
    const result = await teardownCall({ keepOpen: false, reason, stopVoice: true });
    return result;
  }
  function destroyWindowNow() {
    if (!windowAlive()) {
      win = null;
      return;
    }
    destroying = true;
    try { win.destroy?.(); } catch { try { win.close?.(); } catch { /* ignore */ } }
    destroying = false;
    win = null;
  }

  async function startLive() {
    if (!state.open || !bound || !windowAlive()) return stale();
    if (state.starting || state.ending || state.pendingApproval || bound.writer.dialogWaiting ||
        screenShare.confirming() || voiceMedia.closing())
      return { status: 'busy', message: 'Wait for the current Live operation to finish.' };
    if (state.voice.active || state.voice.phase === 'connecting' || state.voice.phase === 'muted') {
      return { status: 'unavailable', message: 'OMP Live is already active in this call.' };
    }
    if (state.dictation.active || dictationConfirming) {
      return { status: 'unavailable', message: 'Finish or cancel Dictation before starting OMP Live.' };
    }
    const epoch = callEpoch, writer = bound.writer;
    const taskModel = modelLabel(writer) || 'the selected task model';
    const startToken = voiceStart = {};
    state.starting = true;
    pushUpdate();
    let response = 0;
    try {
      response = await confirm({
        type: 'question',
        title: 'Start OMP Live call',
        message: 'Start a hands-free OMP Live call with the microphone and speakers on this computer?',
        detail: `OMP Live is a two-way voice call. Spoken requests are delegated as turns to the selected OMP chat (${taskModel}), and public replies/results return to the call. The voice service and task model are separate; a model may not support every tool or screenshot. OMP tool approvals, Linux Computer Use consent and OS permissions still apply separately. End stops the audio and call work.`,
        buttons: ['Cancel', 'Start OMP Live'],
        defaultId: 0, cancelId: 0, noLink: true,
      });
    } finally { if (voiceStart === startToken) state.starting = false; }
    if (voiceStart !== startToken || !still(epoch, writer)) return stale();
    if (response !== 1) { pushUpdate(); return { status: 'canceled' }; }
    if (typeof writer.startLive !== 'function') {
      pushUpdate();
      return { status: 'unavailable', message: 'This OMP chat cannot start Live voice.' };
    }
    suppressLiveEnd = false;
    state.voiceService = 'omp';
    state.voice = { active: false, phase: 'connecting', muted: false, error: '' };
    state.levels = { input: 0, output: 0, at: 0 };
    state.captions = [];
    state.activity = null;
    state.pendingApproval = false;
    state.taskModel = modelLabel(writer) || state.taskModel;
    pushUpdate();
    try {
      timing?.mark(STAGE.connectionStart);
      const result = await writer.startLive();
      if (voiceStart !== startToken) return stale();
      if (!still(epoch, writer)) {
        try { await writer.stopLive?.(); } catch { /* ignore */ }
        return stale();
      }
      if (state.ending) return stale();
      timing?.mark(STAGE.connectionReady);
      state.voice.active = true;
      state.voice.error = '';
      if (state.voice.phase === 'idle' || state.voice.phase === 'connecting' || state.voice.phase === 'error') state.voice.phase = 'listening';
      pushUpdate();
      return { status: 'ready', voice: cleanLine(result?.voice || '', 64) };
    } catch (error) {
      if (voiceStart !== startToken) return stale();
      if (!still(epoch, writer)) {
        try { await writer.stopLive?.(); } catch { /* ignore */ }
        return stale();
      }
      const message = safeVoiceMessage('live_start', error?.message,
        'OMP Live could not start. Check the account, provider and audio device in OMP settings.');
      state.voice = { active: false, phase: 'error', muted: false, error: message };
      state.levels = { input: 0, output: 0, at: 0 };
      pushUpdate();
      return { status: 'error', message };
    }
  }

  function geminiCaption(run, role, text, final) {
    const turn = role === 'user' ? run.inputTurn : run.outputTurn;
    if (!turn) return;
    let entry = state.captions.find(caption => caption.role === role && caption.turn === turn);
    if (!entry) {
      entry = { role, turn, text: '', final: false };
      state.captions.push(entry);
      if (state.captions.length > MAX_CAPTIONS) state.captions.shift();
    }
    if (entry.final) return;
    entry.text = cleanText(entry.text + text, MAX_TEXT);
    entry.final = final;
    if (final && entry.text) addHistoryEntry({
      id: `gemini:${role}:${turn}`, role: `spoken-${role}`, text: entry.text, final: true,
    }, { note: false });
  }

  function queueGeminiEvent(run, frame) {
    if (run.events) { run.events.push(frame); return; }
    run.events = [frame];
    queueMicrotask(() => {
      const events = run.events;
      run.events = null;
      if (!voiceMedia.isCurrent(run)) return;
      const failure = events.find(item => item.type === 'error');
      if (failure) { voiceMedia.fail(run, voiceError(failure.reason)); return; }
      if (!run.ready) return;
      for (const item of events) if (item.type === 'toolCallCancellation') {
        for (const id of item.ids) run.heldResponses.delete(id);
        run.delegation.cancel(item.ids);
      }
      const stop = events.find(item => item.type === 'toolCall' && item.call.name === 'stop_omp');
      if (stop) run.delegation.tool(stop.call);
      const interrupted = events.some(item => item.type === 'interrupted');
      if (interrupted) {
        voiceMedia.flush(run);
        run.delegation.speech({ type: 'interrupted' });
        geminiCaption(run, 'assistant', '', true);
        run.outputTurn++;
      }
      const onset = events.find(item => item.type === 'voiceActivity' && item.activity === 'start');
      if (onset && !run.muted) {
        voiceMedia.flush(run);
        screenShare.forceFrame();
        run.inputTurn++;
        run.inputRaw = '';
        if (!stop) run.delegation.speech(onset);
      }
      let changed = false;
      for (const item of events) {
        if (!voiceMedia.isCurrent(run)) break;
        switch (item.type) {
          case 'audio':
            if (!interrupted && !run.suppressOutput) voiceMedia.play(run, item.pcm);
            break;
          case 'transcription':
            if (item.role === 'input' && !run.muted) {
              geminiCaption(run, 'user', item.text, item.finished);
              if (!stop) {
                run.inputRaw = (run.inputRaw + item.text).slice(0, MAX_TEXT + 1);
                run.delegation.speech({ ...item, text: item.finished ? run.inputRaw : item.text });
                if (item.finished) run.inputRaw = '';
              }
            } else if (item.role === 'output') geminiCaption(run, 'assistant', item.text, item.finished);
            changed = true;
            break;
          case 'voiceActivity':
            if (item.activity === 'end' && !run.muted) {
              timing?.mark(STAGE.speechEnd);
              geminiCaption(run, 'user', '', false);
              if (!stop) run.delegation.speech(item);
              changed = true;
            }
            break;
          case 'generationComplete':
            voiceMedia.final(run);
            break;
          case 'turnComplete':
            run.suppressOutput = false;
            voiceMedia.final(run);
            geminiCaption(run, 'assistant', '', true);
            run.outputTurn++;
            changed = true;
            break;
          case 'usage':
            state.usage = item.usage;
            changed = true;
            break;
          case 'goAway':
            voiceMedia.suspend(run, true);
            run.delegation.speech({ type: 'interrupted' });
            break;
          case 'resumed':
            voiceMedia.suspend(run, false);
            run.client.setSharing(screenShare.state.mode === 'gemini' && screenShare.state.phase === 'sharing');
            for (const [id, args] of run.heldResponses) run.client.respond(id, ...args);
            run.heldResponses.clear();
            screenShare.forceFrame();
            break;
        }
      }
      for (const item of events) {
        if (item.type === 'toolCall' && item !== stop && voiceMedia.isCurrent(run)) run.delegation.tool(item.call);
      }
      if (changed && voiceMedia.isCurrent(run)) pushUpdate();
    });
  }

  function forwardGeminiTurn(run, writer, update) {
    const turn = writer.activeTurn;
    if (update.kind === 'dialog-waiting') { run.delegation.turn(update); return; }
    if (turn && turn.callId !== callId && run.ownedTurn) {
      run.ownedTurn = null;
      run.delegation.turn({ kind: 'takeover' });
      return;
    }
    if (turn?.callId === callId && run.admitting) run.ownedTurn = turn;
    const settled = update.kind === 'settled' || update.kind === 'result' && update.settled === true;
    if (run.ownedTurn && (turn === run.ownedTurn || settled && !turn)) {
      run.delegation.turn(update);
      if (settled) run.ownedTurn = null;
    }
  }

  async function startGemini() {
    if (!state.open || !bound || !windowVisible()) return stale();
    if (!options.geminiConnection) return {
      status: 'unavailable', message: 'Set OMP_DESKTOP_GEMINI_API_KEY, then restart Desktop.',
    };
    if (state.starting || state.ending || state.voice.active || state.voice.phase === 'connecting' ||
        dictationConfirming || state.dictation.active || state.pendingApproval || state.sending || screenShare.active())
      return { status: 'busy', message: 'End other Live activity and stop screen sharing before starting Gemini Live.' };
    const writer = bound.writer;
    const model = writer.model;
    if (!model?.provider || !model.id || writer.checking || writer.verifiedRevision !== writer.revision || writer.dialogWaiting)
      return { status: 'unavailable', message: 'Wait for this chat to be ready to start Gemini Live.' };
    const run = voiceMedia.reserve(win, writer, {
      epoch: callEpoch, sessionId: bound.sessionId, provider: model.provider, modelId: model.id,
    });
    if (!run) return { status: 'busy', message: 'Wait for the previous Live connection to close.' };
    state.starting = true;
    pushUpdate();
    const accepted = await confirm({
      type: 'question', title: 'Start Gemini Live',
      message: 'Send microphone audio to Google Gemini 4 Live?',
      detail: `Google receives microphone audio and captions, separately shared screen images, and public outcomes of tasks you delegate. Free-tier inputs may be used to improve Google products, and paid projects can incur usage charges. Spoken action requests go to ${model.provider}/${model.id} in OMP, where tool approvals still apply. No display is shared until separately approved.`,
      buttons: ['Cancel', 'Start Gemini Live'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (voiceMedia.active() !== run) return stale();
    if (!voiceMedia.isCurrent(run) || !accepted || writer.checking || writer.dialogWaiting ||
        writer.verifiedRevision !== writer.revision || screenShare.active()) {
      voiceMedia.stop();
      state.starting = false;
      pushUpdate();
      return accepted ? stale() : { status: 'canceled' };
    }
    const { createLiveDelegation } = require('./delegation.cjs');
    const canSend = mode => voiceMedia.isCurrent(run) && run.ready && !run.muted && !run.suspended &&
      !state.sending && !state.uncertain && !state.pendingApproval && !changingModel && !writer.checking &&
      !writer.dialogWaiting && writer.verifiedRevision === writer.revision &&
      (mode === 'steer' ? state.sendMode === 'steer' && writer.activeTurn?.callId === callId : !writer.activeTurn);
    run.delegation = createLiveDelegation({
      isCurrent: () => voiceMedia.isCurrent(run) && run.ready,
      canSend,
      send: async (text, mode) => {
        if (!canSend(mode)) return { status: 'busy' };
        timing?.mark(STAGE.delegation);
        run.admitting = true;
        try {
          const receipt = send(text);
          if (writer.activeTurn?.callId === callId) run.ownedTurn = writer.activeTurn;
          return await receipt;
        } finally { run.admitting = false; }
      },
      stop: reason => { if (voiceMedia.isCurrent(run)) void stopCallWork(reason, true); },
      respond: (id, name, result, scheduling) => {
        if (!run.suspended) { run.client.respond(id, name, result, scheduling); return; }
        if (run.heldResponses.size < 32) run.heldResponses.set(id, [name, result, scheduling]);
        else voiceMedia.fail(run, 'Gemini Live could not resume the pending task results.');
      },
      review: text => { state.voiceReview = cleanLine(text, 1000); pushUpdate(); },
      onOverflow: () => voiceMedia.fail(run, 'Gemini Live reached the call request limit. Start a new call to continue.'),
    });
    run.heldResponses = new Map();
    run.inputTurn = 0;
    run.inputRaw = '';
    run.outputTurn = 1;
    state.starting = false;
    state.voiceService = 'gemini';
    state.voice = { active: false, phase: 'connecting', muted: false, error: '' };
    state.captions = [];
    pushUpdate();
    const result = await voiceMedia.start(run);
    if (result.status !== 'ready' || !voiceMedia.isCurrent(run)) return result;
    run.client.setSharing(false);
    state.voice = { active: true, phase: 'listening', muted: false, error: '' };
    pushUpdate();
    return result;
  }

  async function muteLive(muted) {
    if (state.voiceService === 'gemini' && typeof muted === 'boolean') {
      const run = voiceMedia.active();
      if (!run || !voiceMedia.isCurrent(run)) return stale();
      if (muted) { run.delegation?.speech({ type: 'interrupted' }); state.voiceReview = ''; }
      const result = await voiceMedia.mute(muted);
      if (voiceMedia.isCurrent(run) && result.status === 'ready') {
        state.voice.muted = result.muted;
        state.voice.phase = result.muted ? 'muted' : 'listening';
        pushUpdate();
      }
      return result;
    }
    if (typeof muted !== 'boolean') return { status: 'error', message: 'Choose whether to mute the microphone.' };
    if (!state.open || !bound || !windowAlive()) return stale();
    const epoch = callEpoch, writer = bound.writer;
    if (typeof writer.muteLive !== 'function') return { status: 'unavailable', message: 'OMP Live is not active in this chat.' };
    try {
      const result = await writer.muteLive(muted);
      if (!still(epoch, writer)) return stale();
      if (!result || typeof result.muted !== 'boolean') {
        throw new Error('OMP did not confirm the microphone mute state.');
      }
      state.voice.muted = result.muted;
      if (state.voice.active) state.voice.phase = result.muted ? 'muted' : 'listening';
      state.voice.error = '';
      pushUpdate();
      return { status: 'ready', muted: result.muted };
    } catch (error) {
      if (!still(epoch, writer)) return stale();
      const message = safeVoiceMessage('live_mute', error?.message,
        'OMP could not change the microphone mute state. Check OMP Live and retry.');
      pushUpdate();
      return { status: 'error', message };
    }
  }

  async function startDictation() {
    if (!state.open || !bound || !windowAlive()) return stale();
    if (state.voice.active || state.voice.phase === 'connecting' || state.voice.phase === 'muted') {
      return { status: 'unavailable', message: 'End the Live call before using Dictation.' };
    }
    if (dictationConfirming || state.dictation.active) {
      return { status: 'busy', message: 'A Dictation capture is already starting or active.' };
    }
    if (state.starting) return { status: 'busy', message: 'Wait for the Live call confirmation to finish.' };
    dictationConfirming = true;
    const epoch = callEpoch, writer = bound.writer;
    let response = 0;
    try {
      response = await confirm({
        type: 'question',
        title: 'Start OMP Dictation',
        message: 'Record microphone audio and transcribe editable text in the Live assistant?',
        detail: 'The installed OMP uses this profile’s configured Dictation role and stt.enabled setting. Audio may be sent to a cloud speech provider; a first local speech model may need to download or fall back according to OMP’s configuration. Finish appends text once to the floating draft. Cancel returns no text. No chat prompt is sent automatically.',
        buttons: ['Cancel', 'Start dictation'],
        defaultId: 0, cancelId: 0, noLink: true,
      });
    } finally { dictationConfirming = false; }
    if (!still(epoch, writer)) return stale();
    if (response !== 1) return { status: 'canceled' };
    if (typeof writer.startDictation !== 'function') {
      return { status: 'unavailable', message: 'This OMP chat cannot start Dictation.' };
    }
    const captureId = randomUUID();
    cancelledDictations.delete(captureId);
    finalizedDictations.delete(captureId);
    state.dictation = { active: true, state: 'starting', captureId, preview: '', error: '', startedAt: Date.now() };
    pushUpdate();
    try {
      await writer.startDictation(captureId);
      if (!still(epoch, writer)) {
        markDictationCancelled(captureId);
        try { await writer.stopDictation?.(); } catch { /* ignore */ }
        return stale();
      }
      if (cancelledDictations.has(captureId) || state.dictation.captureId !== captureId) {
        try { await writer.stopDictation?.(); } catch { /* ignore */ }
        return { status: 'canceled' };
      }
      if (state.dictation.state === 'starting') state.dictation.state = 'recording';
      if (!state.dictation.startedAt) state.dictation.startedAt = Date.now();
      pushUpdate();
      return { status: 'ready', captureId };
    } catch (error) {
      if (cancelledDictations.has(captureId)) return { status: 'canceled' };
      if (!still(epoch, writer)) {
        try { await writer.stopDictation?.(); } catch { /* ignore */ }
        return stale();
      }
      const terminalMessage = state.dictation.captureId === '' && !state.dictation.active ? state.dictation.error : '';
      const message = terminalMessage || safeVoiceMessage('dictation_start', error?.message,
        'OMP Dictation could not start. Check the Dictation role, account and microphone.');
      clearDictation(message);
      pushUpdate();
      return { status: 'error', message };
    }
  }

  async function finishDictation() {
    if (!state.open || !bound || !windowAlive()) return stale();
    if (!state.dictation.active || !state.dictation.captureId) return { status: 'idle' };
    const captureId = state.dictation.captureId;
    const epoch = callEpoch, writer = bound.writer;
    state.dictation.state = 'transcribing';
    pushUpdate();
    let result;
    try {
      if (typeof writer.stopDictation !== 'function') throw new Error('OMP Dictation is unavailable in this chat.');
      result = await writer.stopDictation();
    } catch (error) {
      if (!still(epoch, writer)) return stale();
      const cancelled = cancelledDictations.has(captureId);
      const message = safeVoiceMessage('dictation_stop', error?.message,
        'OMP Dictation failed. Check the Dictation role, account and microphone.');
      if (state.dictation.captureId === captureId) clearDictation(cancelled ? '' : message);
      pushUpdate();
      return cancelled ? { status: 'canceled' } : { status: 'error', message };
    }
    if (!still(epoch, writer)) return stale();
    if (cancelledDictations.has(captureId)) return { status: 'canceled' };
    const text = cleanText(typeof result?.text === 'string' ? result.text : '', MAX_TEXT);
    let append = null;
    if (text.trim() && finalizeDictation(captureId, text)) append = { id: captureId, text };
    if (state.dictation.captureId === captureId) clearDictation();
    pushUpdate(append ? { append } : undefined);
    return { status: 'ready', text, appended: Boolean(append) };
  }

  function cancelDictation() {
    if (!state.open || !bound || !windowAlive()) return stale();
    if (!state.dictation.active && !state.dictation.captureId) return { status: 'idle' };
    const captureId = state.dictation.captureId;
    if (captureId) markDictationCancelled(captureId);
    clearDictation();
    const writer = bound.writer;
    if (captureId && writer && typeof writer.stopDictation === 'function') {
      void Promise.resolve().then(() => writer.stopDictation()).catch(() => {});
    }
    pushUpdate();
    return { status: 'canceled' };
  }

  async function send(text) {
    if (typeof text !== 'string') return { status: 'error', message: 'Enter plain text to send.' };
    if (!text.trim()) return { status: 'error', message: 'Enter plain text to send.' };
    if (text.length > MAX_DRAFT) return { status: 'error', message: 'Enter plain text (max 10000 characters).' };
    if (!state.open || !bound || !windowAlive()) return stale();
    if (state.sending) return { status: 'busy', message: 'OMP is still processing the previous message.' };
    if (state.ending) return { status: 'busy', message: 'Wait for the Live call to finish closing.' };
    if (state.uncertain) return { status: 'uncertain', message: 'OMP did not confirm the previous message. Check the chat before sending from Live again.' };
    if (state.sendMode === 'blocked') {
      return { status: 'error', message: 'This chat is working on something else. Wait for it to settle before sending from Live.' };
    }
    const epoch = callEpoch, writer = bound.writer;
    if (typeof writer.promptFromCall !== 'function') {
      return { status: 'unavailable', message: 'This OMP chat cannot accept a Live assistant message.' };
    }
    state.sending = true;
    notifyState();
    try {
      const result = await writer.promptFromCall(text, callId);
      if (!still(epoch, writer)) return stale();
      if (!result || result.status !== 'admitted') {
        const status = result?.status === 'uncertain' ? 'uncertain' : 'error';
        if (status === 'uncertain') state.uncertain = true;
        pushUpdate();
        return { status, message: status === 'uncertain'
          ? 'OMP may have accepted the message. Check the chat before retrying.'
          : 'OMP did not accept that message. Your draft was kept.' };
      }
      state.uncertain = false;
      pushUpdate();
      return { status: 'admitted' };
    } catch (error) {
      if (!still(epoch, writer)) return stale();
      const uncertain = error?.uncertain === true;
      if (uncertain) state.uncertain = true;
      const message = safePromptError(error, 'OMP did not accept that message. Your draft was kept.');
      pushUpdate();
      return { status: uncertain ? 'uncertain' : 'error', message };
    } finally {
      state.sending = false;
      notifyState();
    }
  }

  function openChat() {
    if (!state.open || !bound || !windowAlive()) return stale();
    if (typeof bound.showMain !== 'function') return { status: 'unavailable', message: 'The main OMP window is unavailable.' };
    try { bound.showMain(); return { status: 'focused' }; }
    catch { return { status: 'unavailable', message: 'Could not show the OMP chat.' }; }
  }
  function expand(value) {
    if (typeof value !== 'boolean') return { status: 'error', message: 'Choose whether to expand the Live assistant.' };
    if (!state.open || !bound || !windowAlive()) return stale();
    state.expanded = value;
    state.folded = false;
    pushUpdate();
    return { status: 'ready', expanded: state.expanded };
  }
  function clearInk() {
    if (!state.open || !bound || !windowAlive()) return stale();
    try { inkHost?.clear?.(); } catch { /* best-effort */ }
    return { status: 'cleared' };
  }
  async function stopAction() {
    if (!state.open || !bound || !windowAlive()) return stale();
    return stopCallWork('stop');
  }
  async function endAction() {
    if (!state.open || !bound || !windowAlive()) return stale();
    return teardownCall({ keepOpen: true, reason: 'end', stopVoice: true });
  }
  async function closeAction() {
    if (!state.open && !windowAlive()) return { status: 'closed' };
    const result = await teardownCall({ keepOpen: true, reason: 'close', stopVoice: true });
    setTimeout(() => {
      if (!state.open) return;
      ++callEpoch;
      bound = null;
      callId = '';
      state.open = false;
      unregisterEmergency();
      resetRuntimeState();
      notifyState();
      destroyWindowNow();
    }, 0);
    return { ...result, status: 'closed' };
  }

  function shortcutHandler() {
    if (state.open && windowAlive()) {
      state.folded = !state.folded;
      if (!state.folded) {
        try { win.showInactive?.(); keepOnTop(); } catch { /* ignore */ }
      }
      pushUpdate();
      return;
    }
    try { options.onToggleRequested?.(); } catch { /* main dispatches to active workspace */ }
  }
  function applyShortcutChoice(choice) {
    if (!SHORTCUTS.includes(choice)) return { status: 'error', message: 'Choose Ctrl+Space, Ctrl+Shift+Space or Off.' };
    if (choice === currentShortcut && (choice === 'off' || currentShortcutRegistered)) {
      state.shortcut = {
        choice, registered: currentShortcutRegistered, unavailable: false, message: '',
        choices: [...SHORTCUTS],
      };
      return { status: 'ready', choice };
    }
    const previous = currentShortcut;
    const previousRegistered = currentShortcutRegistered;
    if (currentShortcutRegistered && previous && previous !== choice) {
      try { globalShortcut?.unregister?.(previous); } catch { /* ignore */ }
      currentShortcutRegistered = false;
      currentShortcut = null;
    }
    if (choice === 'off') {
      currentShortcut = null;
      currentShortcutRegistered = false;
      state.shortcut = { choice: 'off', registered: false, unavailable: false, message: '', choices: [...SHORTCUTS] };
      return { status: 'ready', choice: 'off' };
    }
    let ok = false;
    try { ok = globalShortcut?.register?.(choice, shortcutHandler) === true; } catch { ok = false; }
    if (!ok) {
      let restored = false;
      if (previous && previous !== choice && previousRegistered && !currentShortcutRegistered) {
        try { restored = globalShortcut?.register?.(previous, shortcutHandler) === true; } catch { restored = false; }
        if (restored) { currentShortcut = previous; currentShortcutRegistered = true; }
      }
      const effective = currentShortcut || 'off';
      const message = `${choice} is already in use or unavailable. ${effective !== 'off' ? `Kept ${effective}.` : 'Use the tray or sidebar instead.'}`;
      state.shortcut = {
        choice: effective, preferred: choice, registered: Boolean(currentShortcutRegistered),
        unavailable: true, message, choices: [...SHORTCUTS],
      };
      return { status: 'unavailable', choice: effective, message };
    }
    currentShortcut = choice;
    currentShortcutRegistered = true;
    state.shortcut = { choice, registered: true, unavailable: false, message: '', choices: [...SHORTCUTS] };
    return { status: 'ready', choice };
  }
  function initializeShortcut() {
    const configured = SHORTCUTS.includes(preferences.shortcut) ? preferences.shortcut : undefined;
    if (configured === 'off') { applyShortcutChoice('off'); return; }
    const attempt = configured || DEFAULT_SHORTCUT_ATTEMPT;
    const result = applyShortcutChoice(attempt);
    if (result.status === 'ready' && configured === undefined && userDataDir) {
      preferences = { ...preferences, shortcut: attempt };
      void writeLiveAssistantPreferences(userDataDir, { shortcut: attempt }).catch(() => {});
    }
  }
  async function persistPreference(patch) {
    if (!userDataDir) return false;
    try { await writeLiveAssistantPreferences(userDataDir, patch); return true; } catch { return false; }
  }
  function readPreferences() {
    return { status: 'ready', preferredVoiceService: preferences.preferredVoiceService === 'gemini' ? 'gemini' : 'omp',
      geminiAvailable: Boolean(options.geminiConnection), shortcut: state.shortcut.choice,
      shortcutMessage: state.shortcut.message, useXwayland: preferences.useXwayland === true };
  }
  async function setPreference(name, value) {
    if (name === 'shortcut') return setShortcut(value);
    if (name === 'useXwayland') return setUseXwayland(value);
    if (name !== 'preferredVoiceService' || !['omp', 'gemini'].includes(value))
      return { status: 'error', message: 'Choose a valid Live assistant preference.' };
    if (value === 'gemini' && !options.geminiConnection)
      return { status: 'unavailable', message: 'Restart with OMP_DESKTOP_GEMINI_API_KEY before choosing Gemini Live.' };
    try {
      if (!userDataDir) throw new Error();
      await writeLiveAssistantPreferences(userDataDir, { preferredVoiceService: value });
    } catch { return { status: 'error', message: 'Could not save the Live voice preference.' }; }
    preferences = { ...preferences, preferredVoiceService: value };
    pushUpdate();
    return readPreferences();
  }
  function registerEmergency() {
    if (emergencyShortcutRegistered) return;
    if (!globalShortcut || typeof globalShortcut.register !== 'function') {
      emergencyMessage = 'System global emergency stop is unavailable. Stop and End remain available in the bar and tray.';
      state.emergencyStop = { registered: false, message: emergencyMessage };
      return;
    }
    let ok = false;
    try { ok = globalShortcut.register('Ctrl+Shift+Esc', () => { void stopCallWork('emergency-stop'); }) === true; }
    catch { ok = false; }
    emergencyShortcutRegistered = ok;
    emergencyMessage = ok ? '' : 'Ctrl+Shift+Esc is already used by another application. Stop and End remain available in the bar and tray.';
    state.emergencyStop = { registered: ok, message: emergencyMessage };
  }
  function unregisterEmergency() {
    if (!emergencyShortcutRegistered) return;
    try { globalShortcut?.unregister?.('Ctrl+Shift+Esc'); } catch { /* ignore */ }
    emergencyShortcutRegistered = false;
    emergencyMessage = '';
    state.emergencyStop = { registered: false, message: '' };
  }
  function unregisterOwnedShortcut() {
    if (!currentShortcutRegistered || !currentShortcut) return;
    try { globalShortcut?.unregister?.(currentShortcut); } catch { /* ignore */ }
    currentShortcutRegistered = false;
    currentShortcut = null;
  }
  async function setShortcut(choice) {
    if (typeof choice !== 'string') return { status: 'error', message: 'Choose a valid Live assistant shortcut.' };
    const result = applyShortcutChoice(choice);
    if (result.status === 'ready') {
      preferences = { ...preferences, shortcut: choice };
      if (!await persistPreference({ shortcut: choice })) {
        const message = 'Shortcut changed for this launch only. The preference could not be saved.';
        if (state.shortcut.choice === choice) state.shortcut.message = message;
        pushUpdate();
        return { status: 'error', message };
      }
    }
    pushUpdate();
    return result;
  }
  async function setUseXwayland(value) {
    if (typeof value !== 'boolean') return { status: 'error', message: 'Choose whether screen ink uses XWayland.' };
    if (value) {
      if (!env.DISPLAY) {
        return { status: 'unavailable', message: 'Screen ink with XWayland needs an X11 display (DISPLAY is unset). Restart from a session where DISPLAY is available.' };
      }
      if (options.hasExplicitOzonePlatform === true) {
        return { status: 'unavailable', message: 'An explicit --ozone-platform switch is already set for this launch. Remove it or choose --ozone-platform=x11 manually, then relaunch.' };
      }
    }
    if (!await persistPreference({ useXwayland: value }))
      return { status: 'error', message: 'Could not save the XWayland preference.' };
    preferences = { ...preferences, useXwayland: value };
    pushUpdate();
    return {
      status: 'ready', useXwayland: value,
      message: value ? 'Applies at the next manual launch. No automatic relaunch was started.' : '',
    };
  }

  function createWindow(bounds) {
    win = new BrowserWindow({
      x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
      frame: false, transparent: true, backgroundColor: '#00000000', alwaysOnTop: true,
      skipTaskbar: true, resizable: false, minimizable: false, maximizable: false,
      fullscreenable: false, focusable: true, hasShadow: false, show: false,
      title: 'OMP Live assistant',
      webPreferences: {
        preload,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
        partition: `omp-call-${randomUUID()}`,
      },
    });
    keepOnTop();
    const contents = win.webContents;
    contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    contents.on?.('will-navigate', event => event.preventDefault());
    contents.on?.('will-redirect', event => event.preventDefault());
    screenShare.install(contents);
    contents.on?.('render-process-gone', () => {
      if (!destroying) void teardownCall({ keepOpen: false, reason: 'crash', stopVoice: true });
    });
    contents.on?.('unresponsive', () => {
      if (!destroying) void teardownCall({ keepOpen: false, reason: 'unresponsive', stopVoice: true });
    });
    contents.on?.('did-finish-load', () => { pushUpdate(); });
    win.once?.('ready-to-show', () => {
      if (!windowAlive() || destroying) return;
      try { win.setIgnoreMouseEvents?.(false); } catch { /* ignore */ }
      win.showInactive?.();
      keepOnTop();
      pushUpdate();
    });
    win.on?.('show', keepOnTop);
    win.on?.('focus', keepOnTop);
    win.on?.('blur', keepOnTop);
    win.on?.('move', () => {
      screenShare.layout();
      if (destroying || !state.open || Date.now() < suppressMoveUntil) return;
      clearTimeout(snapTimer);
      snapTimer = setTimeout(() => { snapTimer = null; snapToAnchor(); }, 280);
      snapTimer.unref?.();
    });
    win.on?.('moved', () => {
      if (destroying || !state.open || Date.now() < suppressMoveUntil) return;
      clampCallWindow();
    });
    win.on?.('hide', () => {
      if (destroying || !state.open) return;
      void teardownCall({ keepOpen: false, reason: 'hidden', stopVoice: true });
    });
    win.on?.('closed', () => {
      if (destroying) return;
      win = null;
      if (state.open) void teardownCall({ keepOpen: false, reason: 'closed', stopVoice: true });
    });
    void win.loadFile(page).catch(() => {
      if (!destroying) void teardownCall({ keepOpen: false, reason: 'load-failed', stopVoice: true });
    });
  }

  async function open(binding) {
    if (closedHost) return { status: 'unavailable', message: 'The Live assistant is shutting down.' };
    if (state.ending) return { status: 'busy', message: 'Wait for the previous Live call to close.' };
    if (!bindingValid(binding)) {
      return { status: 'unavailable', message: 'Open a verified connected OMP chat before using the Live assistant.' };
    }
    if (state.open && bound && windowAlive()) {
      const same = bound.writer === binding.writer && bound.generation === binding.generation &&
        bound.sessionId === binding.sessionId && bound.view === binding.view && safeCurrent();
      if (same) {
        bound = { ...binding };
        state.folded = false;
        state.taskModel = modelLabel(binding.writer) || state.taskModel;
        try { win.show(); win.focus?.(); } catch { try { win.showInactive?.(); } catch { /* ignore */ } }
        keepOnTop();
        pushUpdate();
        return { status: 'ready', reopened: true };
      }
      await closeCall('replaced');
      if (!bindingValid(binding)) return { status: 'unavailable', message: 'The selected OMP chat changed before the Live assistant opened.' };
    }
    resetRuntimeState();
    callEpoch += 1;
    bound = { ...binding };
    callId = randomUUID();
    timing = createTiming(env.OMP_DESKTOP_LIVE_TIMING === '1');
    state.open = true;
    state.folded = false;
    state.expanded = false;
    state.taskModel = modelLabel(binding.writer);
    state.computer = { state: 'off', label: '', diagnostic: '' };
    state.computerReady = false;
    try {
      const status = binding.computerWriter?.status?.();
      if (status && typeof status === 'object') {
        state.computer = {
          state: COMPUTER_STATES.has(status.state) ? status.state : 'off',
          label: cleanLine(status.actionLabel || '', 80),
          diagnostic: cleanLine(status.diagnostic || '', 240),
        };
        state.computerReady = status.instrumented === true ||
          ['ready', 'observing', 'controlling'].includes(state.computer.state);
      }
    } catch { /* passive status only */ }
    cancelledDictations.clear();
    finalizedDictations.clear();
    suppressLiveEnd = false;
    lastSummary = '';
    attachDisplayListeners();
    registerEmergency();
    createWindow(initialBounds());
    pushUpdate();
    return { status: 'ready', reopened: false };
  }

  function modelChanged(writer) {
    if (!owns(writer)) return;
    state.taskModel = modelLabel(writer);
    pushUpdate();
  }
  async function changeModel(writer, change) {
    if (!owns(writer)) return change();
    const epoch = callEpoch;
    const workPending = () => state.starting || state.sending || state.ending || state.busy ||
      state.pendingApproval || state.dictation.active || dictationConfirming || screenShare.confirming() ||
      writer.activeTurn || writer.dialogWaiting || writer.checking;
    const busy = { status: 'busy', message: 'Wait for Live work or confirmation to finish before switching models.' };
    if (changingModel || workPending()) return busy;
    changingModel = true;
    try {
      if (state.voice.active || state.voice.phase === 'connecting' || screenShare.active()) {
        const accepted = await confirm({
          type: 'question', message: 'End Live and stop screen sharing to switch models?',
          buttons: ['Cancel', 'Switch model'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (!still(epoch, writer)) return stale();
        if (!accepted) return { status: 'canceled' };
        if (workPending()) return busy;
        screenShare.stop();
        if (state.voice.active || state.voice.phase === 'connecting')
          await teardownCall({ keepOpen: true, reason: 'model-change', stopWork: false });
        if (!still(epoch, writer)) return stale();
        if (workPending()) return busy;
      }
      const result = await change();
      if (result?.status === 'ready') modelChanged(writer);
      return result;
    } finally {
      changingModel = false;
      screenShare.refresh();
    }
  }

  function owns(writer) {
    return Boolean(state.open && bound && writer && bound.writer === writer && safeCurrent() && windowAlive());
  }
  function visibleFor(writer) {
    return Boolean(!state.ending && owns(writer) && windowVisible());
  }
  async function invalidate(writer) {
    if (!state.open) return { status: 'idle' };
    if (writer && bound && bound.writer !== writer) return { status: 'idle' };
    return closeCall('invalidated');
  }
  async function shutdown() {
    if (closedHost) return;
    closedHost = true;
    await closeCall('shutdown');
    unregisterOwnedShortcut();
    unregisterEmergency();
    detachDisplayListeners();
    clearTimeout(snapTimer);
    snapTimer = null;
    removeHandlers();
    if (windowAlive()) destroyWindowNow();
    bound = null;
    state.open = false;
    notifyState();
  }

  registerHandler('state', 0, () => publicState(true));
  registerHandler('start', 0, () => startLive());
  registerHandler('start-gemini', 0, () => startGemini());
  registerHandler('mute', 1, muted => muteLive(muted));
  registerHandler('end', 0, () => endAction());
  registerHandler('send', 1, text => {
    const run = voiceMedia.active();
    if (run && state.sendMode === 'steer' && typeof text === 'string' && text.trim()) run.delegation?.reset();
    return send(text);
  });
  registerHandler('dictate', 0, () => startDictation());
  registerHandler('finish', 0, () => finishDictation());
  registerHandler('cancel', 0, () => cancelDictation());
  registerHandler('stop', 0, () => stopAction());
  registerHandler('expand', 1, expanded => expand(expanded));
  registerHandler('open-chat', 0, () => openChat());
  registerHandler('prepare-screen', 2, (mode, question) => {
    if (state.starting || state.ending || state.pendingApproval || bound.writer.dialogWaiting)
      return { status: 'busy', message: 'Wait for the current Live confirmation to finish.' };
    if (mode !== 'gemini' && voiceMedia.active())
      return { status: 'busy', message: 'End Gemini Live before using OMP screen checks.' };
    return screenShare.prepare(bound.writer, mode, question);
  });
  registerHandler('stop-sharing', 0, () => {
    screenShare.stop();
    return { status: 'ready' };
  });
  registerHandler('choose-model', 0, () => {
    try { if (bound.chooseModel?.() === true) return { status: 'ready' }; } catch { /* writer lost */ }
    return { status: 'unavailable', message: 'Wait for this chat to be ready to change models.' };
  });
  registerHandler('close', 0, () => closeAction());
  registerHandler('clear-ink', 0, () => clearInk());
  registerHandler('set-shortcut', 1, choice => setShortcut(choice));
  registerHandler('set-use-xwayland', 1, value => setUseXwayland(value));

  initializeShortcut();
  state.shortcut = { ...state.shortcut, choices: [...SHORTCUTS] };
  state.emergencyStop = { ...state.emergencyStop };

  return { open, owns, visibleFor, voice, turn, computer, invalidate, shutdown, changeModel, modelChanged, readPreferences, setPreference,
    markTiming: (writer, stage) => {
      if (owns(writer) && Object.hasOwn(STAGE, stage)) timing?.mark(STAGE[stage]);
    },
    // Main-only helpers; not exposed to renderer preload.
    stop: () => stopCallWork('tray-stop'),
    end: () => endAction(),
    show: () => {
      if (!windowAlive()) return { status: 'unavailable' };
      state.folded = false;
      try { win.showInactive?.(); win.moveTop?.(); } catch { /* ignore */ }
      keepOnTop();
      pushUpdate();
      return { status: 'ready' };
    },
    summary: () => summary(),
    state: () => publicState(true),
    callId: () => callId,
    dialogParent: () => windowAlive() ? win : null,
  };
}

module.exports = { createCallHost, WINDOW_WIDTH, BASE_HEIGHT, PILL_INSET };
