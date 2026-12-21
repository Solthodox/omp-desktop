'use strict';

// Host-only WebSocket adapter for the optional Gemini Live voice/screen service.
// No credentials, raw provider text, URLs or close reasons leave this module.
const { LIVE_INSTRUCTION, LIVE_TOOL_DECLARATIONS: TOOL_DECLARATIONS } = require('./delegation.cjs');

const ENDPOINT = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=';
const MODEL = 'models/gemini-4-live';
const AUDIO_INPUT_MIME = 'audio/pcm;rate=16000';
const AUDIO_OUTPUT_MIME = 'audio/pcm;rate=24000';
const MAX_MESSAGE = 2 * 1024 * 1024;
const MAX_AUDIO_CHUNK = 256 * 1024;
const MAX_PCM = 64 * 1024;
const MAX_JPEG = 256 * 1024;
const MAX_BUFFERED = 32 * 1024;
const CONGESTION_MS = 250;
const MAX_TOOL_CALLS = 32;
const MAX_TOOL_ARGS = 8 * 1024;
const MAX_TOOL_RESPONSE = 8 * 1024;
const MAX_TOOL_TEXT = 600;
const MAX_CANCEL_IDS = 64;
const MAX_TRANSCRIPTION_TEXT = 4096;
const MAX_HANDLE = 8192;
const MAX_PARTS = 64;
const MAX_DETAILS = 64;
const MAX_TIMER_MS = 10000;

const FAILURE_REASONS = Object.freeze({
  missingKey: 'missing-api-key',
  alreadyStarted: 'already-started',
  startupFailed: 'startup-failed',
  authentication: 'authentication-failed',
  quota: 'quota-exceeded',
  modelUnavailable: 'model-unavailable',
  setupTimeout: 'setup-timeout',
  invalidMessage: 'invalid-message',
  connectionLost: 'connection-lost',
  audioCongestion: 'audio-congestion',
  resumptionFailed: 'resumption-failed',
  providerError: 'provider-error',
  closed: 'closed',
});

const SYSTEM_INSTRUCTION = `${LIVE_INSTRUCTION} Screen sharing status updates are context only; do not acknowledge them aloud.`;

const SHARING_TEXT = Object.freeze({
  true: 'Screen sharing status update: sharing is ON. The selected display is being shared live. Treat this as context only and do not acknowledge it.',
  false: 'Screen sharing status update: sharing is OFF. No display is being shared; do not claim current visibility. Treat this as context only and do not acknowledge it.',
});

const DETAIL_KEYS = ['promptTokensDetails', 'responseTokensDetails', 'cacheTokensDetails', 'toolUsePromptTokensDetails'];
const COUNT_KEYS = ['promptTokenCount', 'responseTokenCount', 'totalTokenCount', 'cachedContentTokenCount', 'toolUsePromptTokenCount', 'thoughtsTokenCount'];
const SCHEDULING = new Set(['WHEN_IDLE', 'SILENT']);

class GeminiLiveError extends Error {
  constructor(reason) {
    super('Gemini Live unavailable');
    this.name = 'GeminiLiveError';
    this.reason = reason;
  }
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function boundedJson(value, max) {
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' && text.length <= max;
  } catch { return false; }
}

function bytesOf(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function decodeBase64(value, maxBytes) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes / 3) * 4) return null;
  if (value.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length > 0 && bytes.length <= maxBytes ? bytes : null;
}

function setupPayload(resumeHandle) {
  return {
    setup: {
      model: MODEL,
      generationConfig: { responseModalities: ['AUDIO'] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: { silenceDurationMs: 500 },
        turnCoverage: 'TURN_INCLUDES_AUDIO_ACTIVITY_AND_ALL_VIDEO',
      },
      proactivity: { proactiveAudio: true, proactiveVideo: true },
      contextWindowCompression: { triggerTokens: '8000', slidingWindow: { targetTokens: '3000' } },
      sessionResumption: resumeHandle ? { handle: resumeHandle } : {},
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    },
  };
}

// createGeminiLive({apiKey, WebSocketImpl, onEvent})
//   WebSocketImpl: constructor implementing addEventListener('open'|'message'|'error'|'close'),
//   send(string), close([code]), bufferedAmount and binaryType (Node/Electron global WebSocket).
//   Optional injection only: setupTimeoutMs (<= 10000) and now() for deterministic tests.
// Returns {start, sendAudio, sendFrame, endAudio, setSharing, respond, close}.
function createGeminiLive({ apiKey, WebSocketImpl, onEvent, setupTimeoutMs = MAX_TIMER_MS, now = () => Date.now() } = {}) {
  let phase = 'idle';
  let socket;
  let opened = false;
  let setupTimer;
  let startResolve, startReject;
  let resumptionHandle;
  let resumeUsed = false;
  let lastSharing;
  let congestedSince = null;
  const timeoutMs = Number.isFinite(setupTimeoutMs) && setupTimeoutMs > 0 ? Math.min(setupTimeoutMs, MAX_TIMER_MS) : MAX_TIMER_MS;
  const emit = event => { try { if (typeof onEvent === 'function') onEvent(event); } catch { /* host callback */ } };

  function clearSetupTimer() {
    if (setupTimer !== undefined) {
      clearTimeout(setupTimer);
      setupTimer = undefined;
    }
  }

  function settleStart(error) {
    const resolve = startResolve, reject = startReject;
    startResolve = startReject = undefined;
    if (error) reject?.(error);
    else resolve?.();
  }

  function closeSocket(old) {
    if (!old) return;
    try { old.close(1000); } catch { /* already closed */ }
  }

  function fail(reason) {
    if (phase === 'closed' || phase === 'failed') return;
    const wasPending = Boolean(startReject);
    const old = socket;
    phase = 'failed';
    socket = undefined;
    opened = false;
    clearSetupTimer();
    closeSocket(old);
    if (wasPending) settleStart(new GeminiLiveError(reason));
    else emit({ type: 'error', reason, fatal: true });
  }

  function currentFailure(generic) {
    if (phase === 'resuming') return FAILURE_REASONS.resumptionFailed;
    return generic;
  }

  function armSetupTimer(ws) {
    clearSetupTimer();
    setupTimer = setTimeout(() => {
      if (ws !== socket) return;
      if (phase === 'connecting') fail(FAILURE_REASONS.setupTimeout);
      else if (phase === 'resuming') fail(FAILURE_REASONS.setupTimeout);
    }, timeoutMs);
    setupTimer.unref?.();
  }

  function connect() {
    if (typeof WebSocketImpl !== 'function') {
      fail(currentFailure(FAILURE_REASONS.startupFailed));
      return;
    }
    let ws;
    try {
      ws = new WebSocketImpl(`${ENDPOINT}${encodeURIComponent(apiKey)}`);
      ws.binaryType = 'arraybuffer';
    } catch {
      fail(currentFailure(FAILURE_REASONS.startupFailed));
      return;
    }
    socket = ws;
    opened = false;
    try {
      ws.addEventListener('open', () => onOpen(ws));
      ws.addEventListener('message', event => onMessage(ws, event));
      ws.addEventListener('error', () => onError(ws));
      ws.addEventListener('close', event => onClose(ws, event));
    } catch {
      fail(currentFailure(FAILURE_REASONS.startupFailed));
      return;
    }
    armSetupTimer(ws);
  }

  function onOpen(ws) {
    if (ws !== socket || opened || (phase !== 'connecting' && phase !== 'resuming')) return;
    opened = true;
    const resumeHandle = phase === 'resuming' ? resumptionHandle : undefined;
    try {
      ws.send(JSON.stringify(setupPayload(resumeHandle)));
    } catch {
      fail(currentFailure(FAILURE_REASONS.startupFailed));
    }
  }

  function onError(ws) {
    if (ws !== socket || phase === 'closed' || phase === 'failed') return;
    fail(currentFailure(phase === 'ready' ? FAILURE_REASONS.connectionLost : FAILURE_REASONS.startupFailed));
  }

  function classifyClose(event) {
    const code = Number(event?.code);
    const reason = typeof event?.reason === 'string' ? event.reason.slice(0, 512).toLowerCase() : '';
    if (/api[_ ]?key|unauthenticated|authentication|unauthori[sz]ed|permission|forbidden/.test(reason)) return FAILURE_REASONS.authentication;
    if (/quota|resource_exhausted|rate limit|rate_limit|too many requests|429/.test(reason)) return FAILURE_REASONS.quota;
    if (/model.*(not found|unavailable|not supported)|not_found|404/.test(reason)) return FAILURE_REASONS.modelUnavailable;
    if (code === 4401 || code === 1401 || code === 4403) return FAILURE_REASONS.authentication;
    if (code === 4429) return FAILURE_REASONS.quota;
    if (code === 4404) return FAILURE_REASONS.modelUnavailable;
    if (phase === 'resuming') return FAILURE_REASONS.resumptionFailed;
    if (phase === 'ready') return FAILURE_REASONS.connectionLost;
    return FAILURE_REASONS.startupFailed;
  }

  function onClose(ws, event) {
    if (ws !== socket || phase === 'closed' || phase === 'failed') return;
    fail(classifyClose(event));
  }

  function providerReason(error) {
    const code = Number(error?.code);
    const status = typeof error?.status === 'string' ? error.status.toUpperCase() : '';
    if (code === 401 || code === 403 || status === 'UNAUTHENTICATED' || status === 'PERMISSION_DENIED') return FAILURE_REASONS.authentication;
    if (code === 429 || status === 'RESOURCE_EXHAUSTED') return FAILURE_REASONS.quota;
    if (code === 404 || status === 'NOT_FOUND') return FAILURE_REASONS.modelUnavailable;
    return phase === 'ready' ? FAILURE_REASONS.providerError : FAILURE_REASONS.startupFailed;
  }

  function onMessage(ws, event) {
    if (ws !== socket || (phase !== 'connecting' && phase !== 'ready' && phase !== 'resuming')) return;
    const data = event?.data;
    let text;
    if (typeof data === 'string') {
      if (Buffer.byteLength(data, 'utf8') > MAX_MESSAGE) return fail(FAILURE_REASONS.invalidMessage);
      text = data;
    } else if (data instanceof ArrayBuffer) {
      if (data.byteLength > MAX_MESSAGE) return fail(FAILURE_REASONS.invalidMessage);
      text = Buffer.from(data).toString('utf8');
    } else if (ArrayBuffer.isView(data)) {
      if (data.byteLength > MAX_MESSAGE) return fail(FAILURE_REASONS.invalidMessage);
      text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
    } else {
      return fail(FAILURE_REASONS.invalidMessage);
    }
    let message;
    try { message = JSON.parse(text); } catch { return fail(FAILURE_REASONS.invalidMessage); }
    if (!isPlainObject(message)) return fail(FAILURE_REASONS.invalidMessage);
    let parsed;
    try { parsed = processMessage(message); } catch { return fail(FAILURE_REASONS.invalidMessage); }
    if (parsed.errorReason) return fail(parsed.errorReason);

    if ('resumptionHandle' in parsed) {
      if (parsed.resumptionHandle === null) resumptionHandle = undefined;
      else resumptionHandle = parsed.resumptionHandle;
    }

    if (parsed.setupComplete) {
      if (phase === 'connecting') {
        phase = 'ready';
        clearSetupTimer();
        settleStart();
      } else if (phase === 'resuming') {
        phase = 'ready';
        clearSetupTimer();
        emit({ type: 'resumed' });
      }
    }

    for (const out of parsed.events) emit(out);

    if (parsed.goAway !== undefined) {
      if (phase === 'ready') beginResume();
      else if (phase === 'resuming') fail(FAILURE_REASONS.resumptionFailed);
    }
  }

  function beginResume() {
    if (phase !== 'ready') return;
    if (!resumptionHandle || resumeUsed) {
      fail(FAILURE_REASONS.resumptionFailed);
      return;
    }
    resumeUsed = true;
    phase = 'resuming';
    lastSharing = undefined;
    congestedSince = null;
    const old = socket;
    socket = undefined;
    opened = false;
    clearSetupTimer();
    closeSocket(old);
    connect();
  }

  // Validate the entire server message before emitting any normalized event.
  function processMessage(message) {
    const events = [];
    const parsed = { events, setupComplete: false, errorReason: '', goAway: undefined };
    const bad = () => { throw new Error('invalid'); };

    if (message.setupComplete !== undefined) {
      if (!(message.setupComplete === true || isPlainObject(message.setupComplete))) bad();
      parsed.setupComplete = true;
    }

    if (message.serverContent !== undefined) processServerContent(message.serverContent, events, bad);
    if (message.voiceActivity !== undefined) processVoiceActivity(message.voiceActivity, events, bad);
    if (message.toolCall !== undefined) processToolCall(message.toolCall, events, bad);
    if (message.toolCallCancellation !== undefined) processCancellation(message.toolCallCancellation, events, bad);

    if (message.sessionResumptionUpdate !== undefined) {
      const update = message.sessionResumptionUpdate;
      if (!isPlainObject(update)) bad();
      if (update.resumable !== undefined && typeof update.resumable !== 'boolean') bad();
      if (update.newHandle !== undefined && typeof update.newHandle !== 'string') bad();
      if (typeof update.newHandle === 'string' && update.newHandle.length > MAX_HANDLE) bad();
      if (update.resumable === false) parsed.resumptionHandle = null;
      else if (typeof update.newHandle === 'string' && update.newHandle) parsed.resumptionHandle = update.newHandle;
    }

    if (message.usageMetadata !== undefined) processUsage(message.usageMetadata, events, bad);

    if (message.error !== undefined) parsed.errorReason = providerReason(message.error);

    if (message.goAway !== undefined) {
      if (!isPlainObject(message.goAway)) bad();
      const { timeLeft } = message.goAway;
      if (timeLeft !== undefined && (typeof timeLeft !== 'string' || timeLeft.length > 64)) bad();
      parsed.goAway = timeLeft === undefined ? {} : { timeLeft };
      events.push({ type: 'goAway', ...parsed.goAway });
    }
    return parsed;
  }

  function processVoiceActivity(raw, events, bad) {
    if (!isPlainObject(raw) || typeof raw.type !== 'string') bad();
    if (raw.type === 'ACTIVITY_START') events.push({ type: 'voiceActivity', activity: 'start' });
    else if (raw.type === 'ACTIVITY_END') events.push({ type: 'voiceActivity', activity: 'end' });
  }

  function processTranscription(role, raw, events, bad) {
    if (!isPlainObject(raw)) bad();
    if (raw.text !== undefined && typeof raw.text !== 'string') bad();
    if (raw.finished !== undefined && typeof raw.finished !== 'boolean') bad();
    const text = raw.text === undefined ? '' : raw.text;
    if (text.length > MAX_TRANSCRIPTION_TEXT) bad();
    events.push({ type: 'transcription', role, text, finished: raw.finished === true });
  }

  function processServerContent(content, events, bad) {
    if (!isPlainObject(content)) bad();
    if (content.voiceActivity !== undefined) processVoiceActivity(content.voiceActivity, events, bad);
    if (content.modelTurn !== undefined) {
      if (!isPlainObject(content.modelTurn)) bad();
      const { parts } = content.modelTurn;
      if (parts !== undefined) {
        if (!Array.isArray(parts) || parts.length > MAX_PARTS) bad();
        for (const part of parts) {
          if (!isPlainObject(part)) bad();
          if (part.inlineData === undefined) continue;
          if (!isPlainObject(part.inlineData) || typeof part.inlineData.mimeType !== 'string') bad();
          if (part.inlineData.mimeType !== AUDIO_OUTPUT_MIME) continue;
          const pcm = decodeBase64(part.inlineData.data, MAX_AUDIO_CHUNK);
          if (!pcm || pcm.length % 2 !== 0) bad();
          events.push({ type: 'audio', pcm });
        }
      }
    }
    if (content.inputTranscription !== undefined) processTranscription('input', content.inputTranscription, events, bad);
    if (content.outputTranscription !== undefined) processTranscription('output', content.outputTranscription, events, bad);
    if (content.interrupted !== undefined) {
      if (typeof content.interrupted !== 'boolean') bad();
      if (content.interrupted) events.push({ type: 'interrupted' });
    }
    if (content.generationComplete !== undefined) {
      if (typeof content.generationComplete !== 'boolean') bad();
      if (content.generationComplete) events.push({ type: 'generationComplete' });
    }
    if (content.turnComplete !== undefined) {
      if (typeof content.turnComplete !== 'boolean') bad();
      if (content.turnComplete) events.push({ type: 'turnComplete' });
    }
  }

  function processToolCall(raw, events, bad) {
    if (!isPlainObject(raw) || !Array.isArray(raw.functionCalls) || raw.functionCalls.length > MAX_TOOL_CALLS) bad();
    for (const call of raw.functionCalls) {
      if (!isPlainObject(call)) bad();
      if (typeof call.id !== 'string' || !call.id || call.id.length > 128) bad();
      if (typeof call.name !== 'string' || !call.name || call.name.length > 128) bad();
      const args = call.args === undefined || call.args === null ? {} : call.args;
      if (!isPlainObject(args) || !boundedJson(args, MAX_TOOL_ARGS)) bad();
      events.push({ type: 'toolCall', call: { id: call.id, name: call.name, args } });
    }
  }

  function processCancellation(raw, events, bad) {
    if (!isPlainObject(raw) || !Array.isArray(raw.ids) || raw.ids.length > MAX_CANCEL_IDS) bad();
    for (const id of raw.ids) if (typeof id !== 'string' || !id || id.length > 128) bad();
    events.push({ type: 'toolCallCancellation', ids: [...raw.ids] });
  }

  function processUsage(raw, events, bad) {
    if (!isPlainObject(raw)) bad();
    const usage = {};
    for (const key of COUNT_KEYS) {
      if (raw[key] === undefined) continue;
      if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || raw[key] < 0) bad();
      usage[key] = Math.min(Math.floor(raw[key]), 1e12);
    }
    for (const key of DETAIL_KEYS) {
      if (raw[key] === undefined) continue;
      if (!Array.isArray(raw[key]) || raw[key].length > MAX_DETAILS) bad();
      const details = [];
      for (const item of raw[key]) {
        if (!isPlainObject(item) || typeof item.modality !== 'string' || item.modality.length > 32) bad();
        if (typeof item.tokenCount !== 'number' || !Number.isFinite(item.tokenCount) || item.tokenCount < 0) bad();
        details.push({ modality: item.modality, tokenCount: Math.min(Math.floor(item.tokenCount), 1e12) });
      }
      usage[key] = details;
    }
    if (Object.keys(usage).length) events.push({ type: 'usage', usage });
  }

  function bufferedAmount() {
    const amount = Number(socket?.bufferedAmount);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
  }

  function writeJson(payload) {
    if (phase !== 'ready' || !socket) return false;
    try {
      socket.send(JSON.stringify(payload));
      return true;
    } catch {
      fail(FAILURE_REASONS.connectionLost);
      return false;
    }
  }

  function start() {
    if (phase !== 'idle') {
      const reason = phase === 'closed' ? FAILURE_REASONS.closed
        : phase === 'failed' ? FAILURE_REASONS.startupFailed
          : FAILURE_REASONS.alreadyStarted;
      return Promise.reject(new GeminiLiveError(reason));
    }
    if (typeof apiKey !== 'string' || !apiKey.trim()) return Promise.reject(new GeminiLiveError(FAILURE_REASONS.missingKey));
    if (typeof WebSocketImpl !== 'function') return Promise.reject(new GeminiLiveError(FAILURE_REASONS.startupFailed));
    phase = 'connecting';
    return new Promise((resolve, reject) => {
      startResolve = resolve;
      startReject = reject;
      connect();
    });
  }

  function sendAudio(pcm) {
    if (phase !== 'ready' || !socket) return false;
    const bytes = bytesOf(pcm);
    if (!bytes || bytes.length === 0 || bytes.length > MAX_PCM || bytes.length % 2 !== 0) return false;
    if (bufferedAmount() > MAX_BUFFERED) {
      const t = Number(now());
      if (congestedSince === null) congestedSince = t;
      else if (t - congestedSince > CONGESTION_MS) {
        fail(FAILURE_REASONS.audioCongestion);
        return false;
      }
      return false;
    }
    congestedSince = null;
    return writeJson({
      realtimeInput: { audio: { mimeType: AUDIO_INPUT_MIME, data: bytes.toString('base64') } },
    });
  }

  function sendFrame(jpeg) {
    if (phase !== 'ready' || !socket) return false;
    const bytes = bytesOf(jpeg);
    if (!bytes || bytes.length < 4 || bytes.length > MAX_JPEG) return false;
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return false;
    if (bufferedAmount() > MAX_BUFFERED) return false;
    return writeJson({
      realtimeInput: { video: { mimeType: 'image/jpeg', data: bytes.toString('base64') } },
    });
  }

  function endAudio() {
    return writeJson({ realtimeInput: { audioStreamEnd: true } });
  }

  function setSharing(active) {
    if (typeof active !== 'boolean' || phase !== 'ready' || !socket) return false;
    if (lastSharing === active) return false;
    if (!writeJson({ realtimeInput: { text: SHARING_TEXT[active] } })) return false;
    lastSharing = active;
    return true;
  }

  function respond(id, name, response, scheduling) {
    if (phase !== 'ready' || !socket) return false;
    if (typeof id !== 'string' || !id || id.length > 128) return false;
    if (typeof name !== 'string' || !name || name.length > 128) return false;
    if (!SCHEDULING.has(scheduling)) return false;
    if (!isPlainObject(response) || !boundedJson(response, MAX_TOOL_RESPONSE)) return false;
    for (const key of Object.keys(response)) if (key !== 'status' && key !== 'text') return false;
    if (typeof response.status !== 'string' || !response.status || response.status.length > 64) return false;
    if (response.text !== undefined && (typeof response.text !== 'string' || response.text.length > MAX_TOOL_TEXT)) return false;
    return writeJson({
      toolResponse: { functionResponses: [{ id, name, response, scheduling }] },
    });
  }

  function close() {
    if (phase === 'closed') return;
    const old = socket;
    const wasPending = Boolean(startReject);
    phase = 'closed';
    socket = undefined;
    opened = false;
    clearSetupTimer();
    closeSocket(old);
    if (wasPending) settleStart(new GeminiLiveError(FAILURE_REASONS.closed));
  }

  return { start, sendAudio, sendFrame, endAudio, setSharing, respond, close };
}

module.exports = {
  createGeminiLive,
  GeminiLiveError,
  FAILURE_REASONS,
  GEMINI_LIVE_MODEL: MODEL,
  SYSTEM_INSTRUCTION,
  TOOL_DECLARATIONS,
};
