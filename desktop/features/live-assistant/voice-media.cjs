'use strict';

const { randomUUID } = require('node:crypto');

const START_LIMIT = 10000;
const SHUTDOWN_LIMIT = 500;
const MICROPHONE_ERROR = 'Gemini Live could not access the microphone or audio output. Check device permissions and retry.';
const CONNECTION_ERROR = 'Gemini Live disconnected. Start a new call to retry.';
const ERRORS = Object.freeze({
  'authentication-failed': 'Gemini Live rejected the launch key. Check the Google project and restart Desktop.',
  'quota-exceeded': 'Gemini Live quota was exhausted. Check Google project limits before retrying.',
  'model-unavailable': 'Gemini 4 Live is unavailable for this Google project.',
  'setup-timeout': 'Gemini Live did not become ready in time. Start a new call to retry.',
  'audio-congestion': 'Gemini Live audio could not keep up with the network. Start a new call to retry.',
  'resumption-failed': 'Gemini Live could not resume. Start a new call to retry.',
});
const voiceError = reason => Object.hasOwn(ERRORS, reason) ? ERRORS[reason] : CONNECTION_ERROR;

function createVoiceMedia({ MessageChannelMain, connect, current, event, levels, timing, failure, refresh }) {
  let active, closing;
  const isCurrent = run => active === run && current(run);
  function post(run, type, payload) {
    try { run.port?.postMessage({ type, generation: run.generation, ...payload }); } catch { /* retiring port */ }
  }
  function reserve(window, writer, identity) {
    if (!connect || !MessageChannelMain || active || closing) return null;
    return active = { window, writer, identity, generation: randomUUID(), at: performance.now(),
      muted: false, firstPlayed: false, outputBudget: 0, outputAt: 0, audioAt: -Infinity };
  }
  function allowAudio(contents, frame) {
    const run = active;
    return Boolean(run && run.authorized && !run.micReady && isCurrent(run) &&
      run.window.webContents === contents && frame === contents.mainFrame);
  }
  function ready(run) {
    if (!isCurrent(run) || !run.micReady || !run.remoteReady || run.ready) return;
    run.ready = true;
    clearTimeout(run.timer);
    timing('connectionReady');
    post(run, 'stream', { enabled: true });
    run.resolveStart?.({ status: 'ready' });
  }
  function acknowledgeClose(run) {
    clearTimeout(run.shutdown);
    if (closing === run) closing = undefined;
    run.port.close();
  }
  function stop(reason = CONNECTION_ERROR) {
    const run = active;
    if (!run) return;
    active = undefined;
    clearTimeout(run.timer);
    run.resolveStart?.({ status: 'error', message: reason });
    run.resolveMute?.({ status: 'error', message: reason });
    if (run.port) {
      closing = run;
      post(run, 'close');
      run.shutdown = setTimeout(() => {
        acknowledgeClose(run);
        if (!run.window.isDestroyed()) run.window.destroy();
      }, SHUTDOWN_LIMIT);
      run.shutdown.unref?.();
    }
    run.client?.close();
  }
  function fail(run, message) {
    if (active !== run) return;
    stop(message);
    failure(message);
  }
  function receive(run, data) {
    if (!data || typeof data !== 'object') return;
    if (run.share && run.share.generation === data.generation) {
      run.share.receive(data);
      return;
    }
    if (data.generation !== run.generation) return;
    if (data.type === 'stopped' && closing === run) { acknowledgeClose(run); return; }
    if (!isCurrent(run)) {
      if (active === run) fail(run, 'The active chat or model changed. Start a new call to continue.');
      return;
    }
    if (data.type === 'ready' && !run.micReady) { run.micReady = true; ready(run); }
    else if (data.type === 'error') {
      fail(run, data.reason === 'playback' ? 'Gemini Live playback fell behind. Start a new call to retry.' : MICROPHONE_ERROR);
    } else if (data.type === 'pcm' && run.ready && !run.muted && !run.suspended) {
      const at = performance.now();
      if (!(data.pcm instanceof ArrayBuffer) || data.pcm.byteLength !== 640) return;
      // Bound renderer burst rate while tolerating short scheduling stalls.
      run.audioAt = Math.max(at - 100, run.audioAt + 20);
      if (run.audioAt > at + 40) return;
      if (data.onset === true) refresh();
      if (Number.isFinite(data.level) && data.level >= 0 && data.level <= 1 && at - (run.levelAt ?? -Infinity) >= 100) {
        run.levelAt = at;
        levels(data.level, 0);
      }
      run.client.sendAudio(Buffer.from(data.pcm));
    } else if (data.type === 'played' && run.ready) {
      if (!run.firstPlayed) { run.firstPlayed = true; timing('played'); }
      levels(0, 1);
    } else if (data.type === 'muted' && run.resolveMute && data.muted === run.muted) {
      const resolve = run.resolveMute;
      run.resolveMute = undefined;
      resolve({ status: 'ready', muted: run.muted });
    }
  }
  async function start(run) {
    if (!isCurrent(run)) return { status: 'stale' };
    run.authorized = true;
    run.at = performance.now();
    timing('connectionStart');
    const started = new Promise(resolve => { run.resolveStart = resolve; });
    run.timer = setTimeout(() => fail(run, 'Gemini Live did not become ready in time. Start a new call to retry.'), START_LIMIT);
    run.timer.unref?.();
    try {
      const { port1, port2 } = new MessageChannelMain();
      run.port = port1;
      port1.on('message', msg => receive(run, msg.data));
      port1.on('close', () => { if (isCurrent(run)) fail(run, MICROPHONE_ERROR); });
      port1.start();
      run.client = connect(frame => {
        if (isCurrent(run)) event(run, frame);
        else if (active === run) fail(run, 'The active chat or model changed. Start a new call to continue.');
      });
      run.window.webContents.postMessage('omp-call:voice-port', { generation: run.generation }, [port2]);
      Promise.resolve(run.client.start()).then(() => {
        if (isCurrent(run)) { run.remoteReady = true; ready(run); }
      }, error => fail(run, voiceError(error?.reason)));
    } catch { fail(run, CONNECTION_ERROR); }
    return started;
  }
  function attachShare(generation, receive) {
    const run = active;
    if (!run?.ready || !isCurrent(run) || run.share) return null;
    const token = { generation, receive };
    run.share = token;
    post(run, 'share-port', { generation });
    return {
      postMessage(data) { if (run.share === token) run.port.postMessage(data); },
      close() { if (run.share === token) run.share = undefined; },
    };
  }
  function play(run, pcm) {
    if (!isCurrent(run) || !run.ready || run.suspended) return;
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > 144000) return;
    const at = performance.now();
    run.outputBudget = Math.max(0, run.outputBudget - Math.max(0, at - run.outputAt)) + pcm.length / 48;
    run.outputAt = at;
    if (run.outputBudget > 3000) { fail(run, 'Gemini Live playback fell behind. Start a new call to retry.'); return; }
    if (!run.firstAudio) { run.firstAudio = true; timing('firstAudio'); }
    post(run, 'play', { pcm: Uint8Array.from(pcm).buffer });
  }
  function flush(run = active) {
    if (!run) return;
    run.outputBudget = 0;
    post(run, 'flush');
    levels(0, 0);
  }
  async function mute(muted) {
    const run = active;
    if (!run?.ready || !isCurrent(run) || run.resolveMute) return { status: 'busy' };
    run.muted = muted;
    if (muted) run.client.endAudio();
    const receipt = new Promise(resolve => { run.resolveMute = resolve; });
    post(run, 'mute', { muted });
    const timer = setTimeout(() => fail(run, MICROPHONE_ERROR), 1000);
    timer.unref?.();
    try { return await receipt; } finally { clearTimeout(timer); }
  }
  function suspend(run, value) {
    if (!isCurrent(run)) return;
    run.suspended = value;
    post(run, 'stream', { enabled: !value });
    if (value) flush(run);
  }
  return { reserve, allowAudio, start, stop, isCurrent, attachShare, play, flush, mute, suspend,
    fail, final: run => post(run, 'play', { final: true }), active: () => active, closing: () => Boolean(closing) };
}

module.exports = { createVoiceMedia, voiceError };
