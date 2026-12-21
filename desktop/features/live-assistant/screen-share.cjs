'use strict';

const { randomUUID } = require('node:crypto');
const THREE_SECONDS = 3000;
const GRANT_MS = 600000;
const MAX_REQUESTS = 60;
const MAX_JPEG = 256 * 1024;

function createScreenShare({ desktopCapturer, MessageChannelMain, screen, dialog, window, scope, current,
  paused, update, timing, allowAudio, google, attachShare, now = () => performance.now() }) {
  let grant, closing;
  const state = { phase: 'idle', mode: '', recipient: '', count: 0, limit: 0, message: '', note: '' };
  const publish = fields => { Object.assign(state, fields); update(); };
  const same = g => grant === g && now() < (g.expiresAt ?? Infinity) && current(g.writer, g.scope, g.window) &&
    (g.mode === 'gemini' ? google() === g.google : !google());
  const blocked = g => g.mode !== 'gemini' && paused();
  const post = (g, type, fields) => {
    try { g.port?.postMessage({ type, generation: g.generation, ...fields }); } catch { /* revoked port */ }
  };
  function stop(message = '', clearNote = true) {
    const g = grant;
    grant = undefined;
    if (g) {
      clearTimeout(g.timer);
      if (g.mode === 'gemini') g.google.setSharing(false);
      else g.writer.screenObserver.cancel();
      if (g.port && g.streamGranted) {
        closing = g;
        post(g, 'close');
        const timer = setTimeout(() => {
          if (closing === g) closing = undefined;
          g.port.close();
          if (g.streamGranted && !g.window.isDestroyed()) g.window.destroy();
        }, 500);
        timer.unref?.();
        g.shutdown = timer;
      } else if (g.port) {
        post(g, 'close');
        g.port.close();
      }
    }
    publish({ phase: 'idle', mode: '', recipient: '', count: 0, limit: 0, message, note: clearNote ? '' : state.note });
  }
  function matchesFrame(frame, contents) {
    return contents === grant?.window.webContents && frame === contents.mainFrame && same(grant);
  }
  function ticket(frame, contents) {
    return Boolean(grant && state.phase === 'prepared' && matchesFrame(frame, contents));
  }
  function install(contents) {
    const session = contents.session;
    session?.setPermissionCheckHandler?.((wc, permission, _origin, details) =>
      wc === contents && (permission === 'display-capture' && ticket(wc.mainFrame, wc) ||
        permission === 'media' && details?.mediaType === 'audio' && allowAudio(wc, wc.mainFrame)));
    session?.setPermissionRequestHandler?.((wc, permission, callback, details) => callback(
      wc === contents && details?.isMainFrame === true &&
      (permission === 'display-capture' && ticket(wc.mainFrame, wc) || permission === 'media' &&
        details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio' && allowAudio(wc, wc.mainFrame))));
    session?.setDisplayMediaRequestHandler?.((request, callback) => {
      const g = grant;
      if (!ticket(request.frame, contents) || !request.userGesture || !request.videoRequested || request.audioRequested || blocked(g)) {
        callback(null);
        return;
      }
      publish({ phase: 'choosing' });
      void (async () => {
        const consent = await dialog.showMessageBox(g.window, {
          type: 'question', title: g.mode === 'gemini' ? 'Share a screen with Google' : 'Share a screen with OMP',
          buttons: ['Cancel', 'Choose screen'], defaultId: 0, cancelId: 0, noLink: true,
          message: `Send ${g.mode === 'once' ? 'one selected-screen image' : 'repeated changed images from one selected screen'} to ${g.recipient}?`,
          detail: `${g.mode === 'gemini' ? 'Changed screen images go to Google at most once per second while sharing.' :
            `Screen question: ${g.question}\n${g.mode === 'once' ? 'One request.' : 'Up to 20 requests per minute and 60 per grant, expiring after 10 minutes.'}`} The provider may retain images and charge for usage. Avoid private data and get bystander consent. Already-sent images cannot be recalled.`,
        });
        if (consent.response !== 1 || !same(g) || blocked(g)) return null;
        const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
        if (!same(g) || blocked(g) || !sources.length) return null;
        let source = sources[0];
        // The portal picks a single source itself; X11 requires explicit selection.
        if (sources.length > 1 || process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
          const displays = screen.getAllDisplays();
          const result = await dialog.showMessageBox(g.window, {
            type: 'question', title: 'Choose a display', message: 'Which display should be shared?',
            buttons: ['Cancel', ...sources.map(s => {
              const index = displays.findIndex(d => String(d.id) === s.display_id);
              return `${s.name}${index >= 0 ? ` · Display ${index + 1}` : ''}`;
            })], defaultId: 0, cancelId: 0, noLink: true,
          });
          if (!same(g) || blocked(g) || !(result.response > 0)) return null;
          source = sources[result.response - 1];
        }
        if (!source || !same(g)) return null;
        const displays = screen.getAllDisplays();
        g.display = displays.find(d => String(d.id) === source.display_id) ||
          (displays.length === 1 && process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ? displays[0] : null);
        if (g.mode === 'gemini') {
          g.port = attachShare(g.generation, data => void receive(g, data));
          if (!g.port) return null;
        } else {
          const { port1, port2 } = new MessageChannelMain();
          g.port = port1;
          port1.on('message', event => void receive(g, event.data));
          port1.start();
          contents.postMessage('omp-call:screen-port', { generation: g.generation, mode: g.mode }, [port2]);
        }
        g.streamGranted = true;
        return { video: source };
      })().catch(() => null).then(result => {
        if (result && same(g)) callback(result);
        else {
          callback(null);
          if (grant === g) stop('Screen selection canceled or unavailable.');
        }
      });
    });
  }
  function layout() {
    const g = grant;
    if (!g?.display || !g.port || !same(g)) return;
    const windowBounds = g.window.getBounds();
    const { bounds } = g.display;
    const geometry = `${windowBounds.x},${windowBounds.y},${windowBounds.width},${windowBounds.height}`;
    if (geometry === g.geometry) return;
    g.geometry = geometry;
    post(g, 'mask', { rect: {
      x: (windowBounds.x - bounds.x) / bounds.width, y: (windowBounds.y - bounds.y) / bounds.height,
      width: windowBounds.width / bounds.width, height: windowBounds.height / bounds.height,
    } });
  }
  function refresh() {
    const g = grant;
    if (!g) return;
    if (!same(g)) return stop('The active chat or model changed.');
    if (g.mode !== 'watch' || !g.sharing) return;
    const isPaused = paused();
    if (isPaused === g.paused) return;
    g.paused = isPaused;
    post(g, 'pause', { paused: isPaused });
    publish({ message: isPaused ? 'Watch paused during OMP work' : '' });
  }
  async function prepare(writer, mode, question) {
    const connection = google();
    if (!desktopCapturer || !MessageChannelMain || !dialog || mode !== 'gemini' && !writer.screenObserver)
      return { status: 'unavailable', message: 'Screen checks unavailable with this OMP installation.' };
    if (grant || closing || mode !== 'gemini' && paused()) return { status: 'busy', message: 'Stop the current share or wait for OMP work to finish.' };
    if ((mode === 'gemini') !== Boolean(connection)) return { status: 'unavailable', message: 'Choose screen sharing for the active service.' };
    if (!['once', 'watch', 'gemini'].includes(mode) || typeof question !== 'string' || question.length > 500 ||
        mode === 'watch' && !question.trim() || mode === 'gemini' && question)
      return { status: 'error', message: 'Enter a screen question or condition (up to 500 characters).' };
    const identity = scope(writer);
    if (!identity) return { status: 'stale' };
    const g = grant = { writer, scope: identity, window: window(), mode, question: question.trim() || 'What is currently visible?',
      generation: randomUUID(), recipient: connection ? 'Google Gemini 4 Live' : `${identity.provider}/${identity.modelId}`,
      last: -Infinity, google: connection };
    publish({ phase: 'preparing', message: '', note: '' });
    const result = connection ? { status: 'ready', vision: true } : await writer.screenObserver.capabilities(identity);
    if (!same(g) || blocked(g)) {
      if (grant === g) stop();
      return { status: 'stale' };
    }
    if (result.status !== 'ready' || result.vision !== true) {
      const message = result.status === 'unsupported' ? 'This model can still chat. Choose an OMP vision model for screen checks.' : 'Screen checks unavailable with this OMP installation.';
      stop(message);
      return { status: result.status, message };
    }
    g.expiresAt = now() + 30000;
    g.timer = setTimeout(() => { if (grant === g) stop('Screen selection expired.'); }, 30000);
    g.timer.unref?.();
    publish({ phase: 'prepared', mode, recipient: g.recipient, count: 0, limit: mode === 'once' ? 1 : mode === 'watch' ? MAX_REQUESTS : 0 });
    return { status: 'ready' };
  }
  async function receive(g, data) {
    if (!data || data.generation !== g.generation) return;
    if (data.type === 'stopped') {
      clearTimeout(g.shutdown);
      if (closing === g) closing = undefined;
      g.streamGranted = false;
      if (same(g) && !g.detached) stop('Screen sharing stopped.');
      else if (grant !== g) g.port.close();
      return;
    }
    if (!same(g)) { if (grant === g) stop(); return; }
    if (data.type === 'error') { stop('Screen capture failed.'); return; }
    if (data.type === 'sharing' && state.phase === 'choosing') {
      clearTimeout(g.timer);
      g.sharing = true;
      const duration = g.mode === 'gemini' ? Infinity : g.mode === 'once' ? 15000 : GRANT_MS;
      g.expiresAt = now() + duration;
      if (g.mode === 'gemini') g.google.setSharing(true);
      else {
        g.timer = setTimeout(() => { if (grant === g) stop('Screen sharing expired.', false); }, duration);
        g.timer.unref?.();
      }
      publish({ phase: 'sharing' });
      layout();
      refresh();
      post(g, 'sample');
      return;
    }
    if (data.type !== 'jpeg' || !g.sharing || !Number.isSafeInteger(data.sequence)) return;
    const ack = sent => post(g, 'frame-ack', { sequence: data.sequence, sent });
    const minInterval = g.mode === 'gemini' ? 1000 : THREE_SECONDS;
    if (blocked(g) || g.inFlight || now() - g.last < minInterval) { timing('frameDrop'); ack(false); return; }
    if (!(data.jpeg instanceof ArrayBuffer) || data.jpeg.byteLength > MAX_JPEG) { stop('Screen image exceeded the size limit.'); return; }
    const jpeg = Buffer.from(data.jpeg);
    if (jpeg.length < 4 || jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) {
      stop('Screen capture returned an invalid image.');
      return;
    }
    if (g.mode === 'gemini') {
      g.last = now();
      const fresh = Number.isFinite(data.captureMs) && data.captureMs >= 0 && data.captureMs <= 250;
      const sent = fresh && g.google.sendFrame(jpeg);
      timing('frameCapture', data.captureMs);
      timing(sent ? 'frameOffer' : 'frameDrop');
      ack(sent === true);
      return;
    }
    g.inFlight = true;
    g.last = now();
    timing('frameCapture', data.captureMs);
    timing('frameOffer');
    publish({ count: state.count + 1 });
    if (g.mode === 'once') {
      g.detached = true;
      post(g, 'stop-share');
      publish({ phase: 'checking' });
    }
    const result = await g.writer.screenObserver.observe(g.scope, g.question, jpeg);
    if (!same(g)) { if (grant === g) stop(); return; }
    g.inFlight = false;
    if (result.status !== 'ready') { stop('Screen check failed. Start another check to retry.'); return; }
    const text = result.text;
    if (text && text !== state.note) publish({ note: text });
    if (g.mode === 'once' || state.count >= MAX_REQUESTS) {
      const recipient = g.recipient;
      stop(g.mode === 'watch' ? 'Watch request limit reached.' : '', false);
      publish({ recipient });
    } else ack(true);
  }
  return { state, install, prepare, stop, refresh, layout, forceFrame: () => {
    if (grant?.mode === 'gemini' && grant.sharing && same(grant)) post(grant, 'refresh');
  }, active: () => Boolean(grant), confirming: () => state.phase === 'choosing' };
}

module.exports = { createScreenShare };
