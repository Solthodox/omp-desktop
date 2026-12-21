(() => {
  'use strict';
  const LIMIT = 256 * 1024;
  const WIDTH = 256, HEIGHT = 160;
  let active;
  let voice;
  const video = document.createElement('video');
  video.muted = true;
  const compare = document.createElement('canvas');
  compare.width = WIDTH;
  compare.height = HEIGHT;
  const lumaContext = compare.getContext('2d', { willReadFrequently: true });
  const canvas = document.createElement('canvas');
  const image = canvas.getContext('2d');
  let transfer;

  function post(run, type, fields) {
    // MessagePortMain's transfer list accepts ports, not ArrayBuffers.
    run.port?.postMessage({ type, generation: run.generation, ...fields });
  }
  function stop(run, close = true) {
    if (active === run) {
      active = null;
      clearTimeout(run.wake);
      clearTimeout(run.rebaseTimer);
      if (run.callback) video.cancelVideoFrameCallback(run.callback);
      for (const track of run.stream?.getTracks() || []) track.stop();
      video.srcObject = null;
      canvas.width = canvas.height = 1;
    }
    post(run, 'stopped');
    if (close) {
      run.unlisten?.();
      if (!run.sharedPort) run.port?.close();
    }
  }
  function changed(run, next) {
    if (!run.baseline) return true;
    for (let y = 0; y < HEIGHT; y += 8) for (let x = 0; x < WIDTH; x += 8) {
      let count = 0;
      for (let dy = 0; dy < 8; dy++) for (let dx = 0; dx < 8; dx++) {
        const i = (y + dy) * WIDTH + x + dx;
        if (Math.abs(next[i] - run.baseline[i]) > 8 && ++count === 2) return true;
      }
    }
    return false;
  }
  function sample(run) {
    lumaContext.drawImage(video, 0, 0, WIDTH, HEIGHT);
    const { data } = lumaContext.getImageData(0, 0, WIDTH, HEIGHT);
    const next = run.sample;
    const rect = run.mask;
    const old = run.oldMask;
    const inside = (r, x, y) => r && x >= r.x * WIDTH - 2 && x < (r.x + r.width) * WIDTH + 2 &&
      y >= r.y * HEIGHT - 2 && y < (r.y + r.height) * HEIGHT + 2;
    for (let y = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++) {
      const i = y * WIDTH + x, j = 4 * i;
      const pixels = (77 * data[j] + 150 * data[j + 1] + 29 * data[j + 2]) >> 8;
      if (run.baseline && !inside(rect, x, y) && inside(old, x, y)) run.baseline[i] = pixels;
      next[i] = run.baseline && inside(rect, x, y) ? run.baseline[i] : pixels;
    }
    run.oldMask = null;
    return changed(run, next);
  }
  function schedule(run, when) {
    if (run.wake || run.paused || active !== run) return;
    run.wake = setTimeout(() => {
      run.wake = null;
      void offer(run);
    }, Math.max(0, when - performance.now()));
  }
  function encode(run, edge, quality) {
    const scale = Math.min(1, edge / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    image.drawImage(video, 0, 0, canvas.width, canvas.height);
    return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
  }
  async function offer(run) {
    if (active !== run || run.encoding || run.pending || run.paused || run.rebaseTimer || !run.ready) return;
    const now = performance.now();
    if (run.mode !== 'once' && !sample(run) && !run.force) return;
    if (now < run.next) { schedule(run, run.next); return; }
    run.encoding = true;
    run.offered.set(run.sample);
    try {
      let blob = await encode(run, 1280, 0.75);
      if (active !== run || run.paused) return;
      if (blob?.size > LIMIT) {
        if (run.mode !== 'once') { sample(run); run.offered.set(run.sample); }
        blob = await encode(run, 960, 0.6);
      }
      if (active !== run || run.paused) return;
      if (!blob || blob.size > LIMIT) throw new Error('encode');
      const jpeg = await blob.arrayBuffer();
      if (active !== run || run.paused || run.rebaseTimer) return;
      if (performance.now() - now > 250) { schedule(run, performance.now() + 125); return; }
      run.pending = ++run.sequence;
      run.force = false;
      run.next = performance.now() + (run.mode === 'gemini' ? 1000 : 3000);
      post(run, 'jpeg', { jpeg, sequence: run.pending, captureMs: performance.now() - now });
    } catch { post(run, 'error'); stop(run, false); }
    finally { run.encoding = false; }
  }
  function paint(run, now) {
    if (active !== run) return;
    run.callback = video.requestVideoFrameCallback(time => paint(run, time));
    if (now - run.sampleAt < 125) return;
    run.sampleAt = now;
    void offer(run);
  }
  function attach(run, port, shared = false) {
    run.port = port;
    run.sharedPort = shared;
    const listener = ({ data }) => {
      if (!data || data.generation !== run.generation) return;
      if (data.type === 'close') { stop(run); return; }
      if (active !== run) return;
      if (data.type === 'stop-share') stop(run, false);
      else if (data.type === 'mask') {
        run.oldMask ??= run.mask;
        run.mask = data.rect;
      } else if (data.type === 'sample' && !run.ready) {
        run.ready = true;
        // Let the selection dialog leave the compositor before sampling.
        run.next = performance.now() + 125;
        paint(run, performance.now());
      } else if (data.type === 'pause') {
        run.paused = data.paused === true;
        if (run.paused) { clearTimeout(run.wake); run.wake = null; }
        else schedule(run, run.next);
      } else if (data.type === 'refresh') {
        run.force = true;
        schedule(run, run.next);
      } else if (data.type === 'frame-ack' && run.pending === data.sequence) {
        const rebased = run.rebasedPending === run.pending;
        run.rebasedPending = 0;
        run.pending = 0;
        if (!data.sent && run.mode === 'gemini' && !run.baseline) run.force = true;
        if (data.sent && !rebased) {
          run.baseline ??= new Uint8Array(WIDTH * HEIGHT);
          run.baseline.set(run.offered);
        }
        schedule(run, run.next);
      }
    };
    port.addEventListener('message', listener);
    run.unlisten = () => port.removeEventListener('message', listener);
    port.start();
  }
  window.addEventListener('message', event => {
    if (event.source !== window || event.data?.type !== 'omp-call:screen-port' || event.ports.length !== 1) return;
    if (!active || active.port) { event.ports[0].close(); return; }
    active.generation = event.data.generation;
    active.mode = event.data.mode;
    attach(active, event.ports[0]);
    transfer?.();
  });
  window.addEventListener('pagehide', () => { if (active) stop(active); });
  async function choose() {
    if (active) return;
    const run = active = { next: 0, sampleAt: -Infinity, sequence: 0, sample: new Uint8Array(WIDTH * HEIGHT), offered: new Uint8Array(WIDTH * HEIGHT) };
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (active !== run) { stream.getTracks().forEach(track => track.stop()); return; }
      run.stream = stream;
      const track = stream.getVideoTracks()[0];
      track.addEventListener('ended', () => stop(run, false), { once: true });
      video.srcObject = stream;
      await video.play();
      if (active !== run) return;
      if (!run.port) await new Promise(resolve => {
        const timer = setTimeout(resolve, 250);
        transfer = () => { clearTimeout(timer); resolve(); };
      });
      transfer = null;
      if (active !== run || !run.port || track.readyState !== 'live') { stop(run); return; }
      post(run, 'sharing');
    } catch { if (active === run) { post(run, 'error'); stop(run, false); } }
  }
  function closeVoice(run) {
    if (voice === run) voice = null;
    clearTimeout(run.duckTimer);
    for (const track of run.stream?.getTracks() || []) track.stop();
    run.capture?.disconnect();
    run.playback?.disconnect();
    void run.mic?.close().catch(() => {});
    void run.output?.close().catch(() => {});
    post(run, 'stopped');
    run.port.close();
  }
  function flushVoice(run) {
    run.playing = false;
    clearTimeout(run.duckTimer);
    run.playback?.port.postMessage('flush');
  }
  function voiceMessage(run, data) {
    if (voice !== run || !data) return;
    if (data.type === 'share-port' && active && !active.port) {
      active.mode = 'gemini';
      active.generation = data.generation;
      attach(active, run.port, true);
      transfer?.();
      return;
    }
    if (data.generation !== run.generation) return;
    if (data.type === 'close') closeVoice(run);
    else if (data.type === 'flush') flushVoice(run);
    else if (data.type === 'play') {
      if (data.final) run.playback?.port.postMessage('final');
      if (data.pcm instanceof ArrayBuffer && data.pcm.byteLength <= 144000 && data.pcm.byteLength % 2 === 0)
        run.playback?.port.postMessage(data.pcm, [data.pcm]);
    } else if (data.type === 'mute' || data.type === 'stream') {
      if (data.type === 'mute') run.muted = data.muted === true;
      else run.streaming = data.enabled === true;
      const enabled = run.streaming && !run.muted;
      for (const track of run.stream?.getAudioTracks() || []) track.enabled = enabled;
      run.capture?.port.postMessage(enabled);
      if (data.type === 'mute') post(run, 'muted', { muted: run.muted });
    }
  }
  async function openVoice(run) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }, video: false,
      });
      if (voice !== run) { stream.getTracks().forEach(track => track.stop()); return; }
      run.stream = stream;
      for (const track of stream.getTracks()) {
        track.enabled = false;
        track.addEventListener('ended', () => { if (voice === run) post(run, 'error'); }, { once: true });
      }
      run.mic = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });
      run.output = new AudioContext({ sampleRate: 24000, latencyHint: 'interactive' });
      await Promise.all([run.mic.audioWorklet.addModule('audio-worklet.js'), run.output.audioWorklet.addModule('audio-worklet.js')]);
      if (voice !== run) return;
      run.capture = new AudioWorkletNode(run.mic, 'omp-mic', { channelCount: 1, outputChannelCount: [1] });
      run.playback = new AudioWorkletNode(run.output, 'omp-speech', { numberOfInputs: 0, outputChannelCount: [1] });
      run.mic.createMediaStreamSource(stream).connect(run.capture).connect(run.mic.destination);
      run.playback.connect(run.output.destination);
      run.playback.port.onmessage = ({ data }) => {
        if (voice !== run) return;
        if (data.type === 'drained') run.playing = false;
        else if (data.type === 'played') { run.playing = true; post(run, 'played'); }
        else if (data.type === 'overflow') post(run, 'error', { reason: 'playback' });
      };
      run.capture.port.onmessage = ({ data: pcm }) => {
        if (voice !== run || !run.streaming || run.muted || pcm.byteLength !== 640) return;
        const samples = new Int16Array(pcm);
        let sum = 0;
        for (const sample of samples) sum += (sample / 32768) ** 2;
        const rms = Math.sqrt(sum / samples.length);
        const loud = rms > Math.max(0.02, 3 * run.ambient);
        if (!loud) run.ambient += 0.05 * (rms - run.ambient);
        run.blocks = loud ? run.blocks + 1 : 0;
        const onset = run.blocks === 2;
        if (onset && run.playing) {
          run.playback.port.postMessage('duck');
          clearTimeout(run.duckTimer);
          run.duckTimer = setTimeout(() => run.playback.port.postMessage('restore'), 200);
        }
        const at = performance.now();
        const level = at - run.levelAt >= 100 ? rms : undefined;
        if (level !== undefined) run.levelAt = at;
        post(run, 'pcm', { pcm, onset, level });
      };
      await Promise.all([run.mic.resume(), run.output.resume()]);
      if (voice === run && run.mic.state === 'running' && run.output.state === 'running') post(run, 'ready');
    } catch { if (voice === run) post(run, 'error', { reason: 'microphone' }); }
  }
  window.addEventListener('message', event => {
    if (event.source !== window || event.data?.type !== 'omp-call:voice-port' || event.ports.length !== 1) return;
    if (voice) { event.ports[0].close(); return; }
    const run = voice = { generation: event.data.generation, port: event.ports[0],
      ambient: 0, blocks: 0, levelAt: -Infinity, streaming: false, muted: false, playing: false };
    run.port.addEventListener('message', ({ data }) => voiceMessage(run, data));
    run.port.start();
    void openVoice(run);
  });
  window.addEventListener('pagehide', () => { if (voice) closeVoice(voice); });
  function rebaseAfterPaint() {
    const run = active;
    if (!run?.ready || run.mode !== 'watch' || run.mask || !run.baseline && !run.pending) return;
    if (!run.rebaseTimer) {
      run.baseline ??= run.offered.slice();
      // Preserve a change already visible before the bar repaints. Unlike a
      // forced timer snapshot, the next eligible frame then fulfils that change.
      if (sample(run)) run.force = true;
    }
    clearTimeout(run.rebaseTimer);
    run.rebaseTimer = setTimeout(() => {
      run.rebaseTimer = null;
      if (active !== run || run.mask) { schedule(run, run.next); return; }
      sample(run);
      run.baseline.set(run.sample);
      run.rebasedPending = run.pending;
      schedule(run, run.next);
    }, 150);
  }
  window.ompScreenMedia = Object.freeze({ choose, rebaseAfterPaint });
})();
