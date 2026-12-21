'use strict';

const VOICE_COMMANDS = new Set(['live_start', 'live_mute', 'live_stop', 'dictation_start', 'dictation_stop']);
const VOICE_FAILURE_TEXT = Object.freeze({
  unsupportedLive: 'This installed OMP CLI does not support OMP Live voice over RPC. Update OMP and retry.',
  unsupportedDictation: 'This installed OMP CLI does not support OMP Dictation over RPC. Update OMP and retry.',
  authLive: 'OMP Live needs a ChatGPT (Codex) sign-in. In OMP run `/login openai-codex` (not `codex login`), then retry.',
  offline: 'OMP is in offline mode. OMP Live requires the openai-codex session provider or `live.endpoint` in OMP settings.',
  endpoint: 'Could not connect to the configured Live endpoint. Check `live.endpoint`, the network and the endpoint server.',
  sttDisabled: 'OMP Dictation is disabled in this profile. Enable `stt.enabled` in OMP settings, then retry.',
  speechModel: 'OMP Dictation needs an eligible speech-to-text model and account. Check the Dictation role in OMP settings; a first local model may need to download.',
  codexAuth: 'Codex Desktop dictation needs a current Codex sign-in. Open Codex Desktop or run `codex login`, then retry.',
  codexUnavailable: 'Codex Desktop dictation could not transcribe this audio. Check the Codex sign-in and Codex dictation status in Settings, then retry.',
  microphone: 'OMP could not open the microphone or audio device. Check OS microphone permission and the selected input device.',
  timeout: 'OMP did not respond in time. Check the microphone, account and network, then retry.',
  quotaLive: 'OMP Live voice usage limit reached. Wait for the OpenAI Codex voice usage to reset, or configure the optional Gemini 4 Live service.',
  busy: 'Another OMP voice or dictation session is active. Stop it first.',
  liveStopped: 'OMP Live stopped before it connected.',
  liveStopUnconfirmed: 'OMP did not confirm that Live voice stopped. Disconnected this chat so the microphone could not remain active.',
  dictationStopped: 'OMP Dictation stopped before recording began.',
  dictationStopUnconfirmed: 'OMP did not confirm that Dictation stopped. Disconnected this chat so the microphone could not remain active.',
  unknownLive: 'OMP Live failed. Check the account, provider and audio device in OMP settings.',
  unknownDictation: 'OMP Dictation failed. Check the Dictation role, account and microphone in OMP settings.',
});
const SAFE_VOICE_MESSAGES = new Set(Object.values(VOICE_FAILURE_TEXT));

// Wire errors may include endpoint bodies, credentials, URLs or SDP. Only fixed
// classified messages leave the writer, and only the command kind decides which
// setup instructions are offered.
function mapVoiceFailure(command, raw, code) {
  const live = String(command || '').startsWith('live_');
  const text = typeof raw === 'string' ? raw : '';
  const failureCode = typeof code === 'string' ? code : '';
  if (/OMP_CODEX_DICTATION_AUTH\b/.test(text)) return VOICE_FAILURE_TEXT.codexAuth;
  if (live && /\b429\b|usage[_ -]?limit|usage limit (?:has been )?reached|voice is unavailable until usage resets|premium_usage_limit_reached|\bquota\b/i.test(text)) {
    return VOICE_FAILURE_TEXT.quotaLive;
  }
  if (/OMP_CODEX_DICTATION_(?:UNAVAILABLE|FAILED)\b/.test(text)) return VOICE_FAILURE_TEXT.codexUnavailable;
  if (failureCode === 'unknown_command' || /unknown command|does not support|not supported|unsupported/i.test(text)) {
    return live ? VOICE_FAILURE_TEXT.unsupportedLive : VOICE_FAILURE_TEXT.unsupportedDictation;
  }
  if (/stt\.enabled|speech[- ]to[- ]text is disabled|dictation[^.]*disabled/i.test(text)) {
    return VOICE_FAILURE_TEXT.sttDisabled;
  }
  if (/\b401\b|unauthori[sz]ed|not authenticated|not signed in|no (?:codex )?(?:oauth|auth|account|credentials?)|missing[^.]*(?:auth|credential|token)|openai-codex[^.]*(?:auth|login|sign)|codex[^.]*(?:login|sign[- ]?in)/i.test(text)) {
    return live ? VOICE_FAILURE_TEXT.authLive : VOICE_FAILURE_TEXT.speechModel;
  }
  if (live && /offline|openai-codex session provider|live\.endpoint[^.]*offline|provider[^.]*openai-codex/i.test(text)) {
    return VOICE_FAILURE_TEXT.offline;
  }
  if (/live\.endpoint|endpoint|econnrefused|enotfound|econnreset|fetch failed|network|websocket|socket|transport is closed|tls|certificate/i.test(text)) {
    return live ? VOICE_FAILURE_TEXT.endpoint : VOICE_FAILURE_TEXT.unknownDictation;
  }
  if (!live && /dictation (?:role|model)|speech model|no[^.]*(?:dictation|transcription)[^.]*model|transcription model|asr|whisper|stt model|model[^.]*(?:not|no)[^.]*(?:configured|assigned|eligible|found)|api key|credential|account/i.test(text)) {
    return VOICE_FAILURE_TEXT.speechModel;
  }
  if (/microphone|audio device|audio input|audiocapture|pipewire|alsa|capture device|permission denied|record(?:ing|er)?[^.]*(?:fail|unavailable|open)/i.test(text)) {
    return VOICE_FAILURE_TEXT.microphone;
  }
  if (/already active|already (?:connecting|starting|running)|end dictation|end live voice|session is changing|shutting down|another capture/i.test(text)) {
    return VOICE_FAILURE_TEXT.busy;
  }
  if (/timed out|timeout|did not respond|deadline/i.test(text)) return VOICE_FAILURE_TEXT.timeout;
  return live ? VOICE_FAILURE_TEXT.unknownLive : VOICE_FAILURE_TEXT.unknownDictation;
}

function safeVoiceMessage(command, raw, fallback) {
  if (typeof raw === 'string' && SAFE_VOICE_MESSAGES.has(raw)) return raw;
  const mapped = mapVoiceFailure(command, raw, '');
  if (SAFE_VOICE_MESSAGES.has(mapped)) return mapped;
  return fallback || (String(command || '').startsWith('live_') ? VOICE_FAILURE_TEXT.unknownLive : VOICE_FAILURE_TEXT.unknownDictation);
}

module.exports = { VOICE_COMMANDS, VOICE_FAILURE_TEXT, SAFE_VOICE_MESSAGES, mapVoiceFailure, safeVoiceMessage };
