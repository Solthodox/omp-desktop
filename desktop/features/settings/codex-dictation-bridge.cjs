'use strict';

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readCodexAuth } = require('./codex-auth.cjs');

const MODEL_ID = 'codex-dictation';
const MODEL_SELECTOR = 'omp-codex-dictation/codex-dictation';
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const MAX_WS_PAYLOAD = 2 * 1024 * 1024;
const SESSION_CONNECT_TIMEOUT_MS = 20_000;
const SESSION_START_TIMEOUT_MS = 10_000;
const SESSION_FINISH_TIMEOUT_MS = 120_000;
const CHUNK_BYTES = 16_000;
const PRODUCTION_BASE = 'https://chatgpt.com/backend-api';

class BridgeFailure extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function json(res, status, value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
  });
  res.end(body);
}

function markerFor(error) {
  const code = error instanceof BridgeFailure ? error.code : 'FAILED';
  return `OMP_CODEX_DICTATION_${['AUTH', 'UNAVAILABLE', 'FAILED'].includes(code) ? code : 'FAILED'}`;
}

// The Codex bearer token may only be sent to the fixed Codex backend or to a
// loopback endpoint used by synthetic tests. Never honor an arbitrary remote
// CODEX_API_BASE_URL while holding a real token.
function apiBase(env) {
  const override = typeof env.CODEX_API_BASE_URL === 'string' && env.CODEX_API_BASE_URL.trim()
    ? env.CODEX_API_BASE_URL.trim().replace(/\/+$/, '')
    : '';
  if (!override) return PRODUCTION_BASE;
  if (override === PRODUCTION_BASE) return override;
  let url;
  try { url = new URL(override); } catch { throw new BridgeFailure('UNAVAILABLE'); }
  const host = url.hostname.toLowerCase();
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
  if (!loopback || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new BridgeFailure('UNAVAILABLE');
  }
  return override;
}

function websocketUrl(base, path) {
  let url;
  try { url = new URL(base + path); } catch { throw new BridgeFailure('UNAVAILABLE'); }
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function authHeaders(auth) {
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    'ChatGPT-Account-Id': auth.accountId,
    originator: 'codex_desktop',
    'User-Agent': 'Codex Desktop/26.1215.41732 (Linux; x64)',
    'Accept-Language': 'en-US',
  };
  if (auth.isFedramp) headers['X-OpenAI-Fedramp'] = 'true';
  return headers;
}

function parseWav(input) {
  if (!Buffer.isBuffer(input) || input.length < 44 ||
      input.toString('ascii', 0, 4) !== 'RIFF' || input.toString('ascii', 8, 12) !== 'WAVE') {
    throw new BridgeFailure('FAILED');
  }
  let fmt = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= input.length) {
    const id = input.toString('ascii', offset, offset + 4);
    const size = input.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > input.length) throw new BridgeFailure('FAILED');
    if (id === 'fmt ') {
      if (size < 16) throw new BridgeFailure('FAILED');
      fmt = {
        format: input.readUInt16LE(start),
        channels: input.readUInt16LE(start + 2),
        sampleRate: input.readUInt32LE(start + 4),
        bits: input.readUInt16LE(start + 14),
      };
    } else if (id === 'data') {
      data = input.subarray(start, start + size);
    }
    offset = start + size + (size & 1);
  }
  if (!fmt || !data || fmt.format !== 1 || ![1, 2].includes(fmt.channels) || fmt.bits !== 16 ||
      !Number.isInteger(fmt.sampleRate) || fmt.sampleRate < 8000 || fmt.sampleRate > 96000 ||
      data.length < 2 || (data.length & 1)) throw new BridgeFailure('FAILED');
  if (fmt.channels === 1) return { pcm: data, sampleRate: fmt.sampleRate };
  const frames = Math.floor(data.length / 4);
  if (frames <= 0) throw new BridgeFailure('FAILED');
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) {
    const left = data.readInt16LE(i * 4);
    const right = data.readInt16LE(i * 4 + 2);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((left + right) / 2))), i * 2);
  }
  return { pcm, sampleRate: fmt.sampleRate };
}

class WsConnection extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragment = null;
    this.closed = false;
    this.closeSent = false;
    try { socket.setNoDelay?.(true); } catch { /* ignore */ }
    socket.on('data', chunk => this._data(chunk));
    socket.on('error', error => {
      if (this.listenerCount('error')) this.emit('error', error);
      this._finish(1006, '');
    });
    socket.on('close', () => this._finish(1006, ''));
    if (head?.length) this._data(head);
  }

  _finish(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', { code, reason });
  }

  _fail() {
    if (this.listenerCount('error')) this.emit('error', new Error('WebSocket protocol error.'));
    this.close(1002);
  }

  _data(chunk) {
    if (this.closed) return;
    if (this.buffer.length + chunk.length > MAX_WS_PAYLOAD * 4) {
      this._fail();
      return;
    }
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    this._parse();
  }

  _parse() {
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_PAYLOAD)) { this._fail(); return; }
        length = Number(big);
        offset = 10;
      }
      if (length > MAX_WS_PAYLOAD) { this._fail(); return; }
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      if (opcode === 0x9) {
        this._sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x8) {
        let code = 1000;
        let reason = '';
        if (payload.length >= 2) code = payload.readUInt16BE(0);
        if (payload.length > 2) reason = payload.subarray(2).toString('utf8').slice(0, 200);
        this.closeSent = true;
        this._sendFrame(0x8, payload.subarray(0, 2));
        try { this.socket.end(); } catch { /* ignore */ }
        this._finish(code, reason);
        return;
      }
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode === 0x0) {
          if (!this.fragment) continue;
          this.fragment.chunks.push(payload);
          this.fragment.size += payload.length;
          if (this.fragment.size > MAX_WS_PAYLOAD) { this._fail(); return; }
          if (!fin) continue;
          const full = Buffer.concat(this.fragment.chunks);
          const kind = this.fragment.kind;
          this.fragment = null;
          if (kind === 1) this._emitJson(full.toString('utf8'));
          continue;
        }
        if (!fin) {
          this.fragment = { kind: opcode, chunks: [payload], size: payload.length };
          continue;
        }
        if (opcode === 1) this._emitJson(payload.toString('utf8'));
      }
    }
  }

  _emitJson(text) {
    try {
      const value = JSON.parse(text);
      if (value && typeof value === 'object') this.emit('message', value);
    } catch { /* Ignore malformed server events. */ }
  }

  _sendFrame(opcode, payload) {
    if (!this.socket.writable || this.socket.destroyed) return false;
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | length;
    } else if (length <= 0xffff) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    const mask = crypto.randomBytes(4);
    const masked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) masked[i] = payload[i] ^ mask[i & 3];
    try {
      this.socket.write(Buffer.concat([header, mask, masked]));
      return true;
    } catch {
      return false;
    }
  }

  sendJson(value) {
    if (this.closed || this.closeSent) return false;
    return this._sendFrame(1, Buffer.from(JSON.stringify(value), 'utf8'));
  }

  close(code = 1000) {
    if (this.closeSent || this.closed) return;
    this.closeSent = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    this._sendFrame(8, payload);
    try { this.socket.end(); } catch { /* ignore */ }
    const timer = setTimeout(() => { try { this.socket.destroy(); } catch { /* ignore */ } }, 250);
    timer.unref?.();
  }
}

function openWebSocket(urlString, { headers = {}, protocols = [], timeoutMs = 10_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let req;
    let socket;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      cleanup();
      try { req?.destroy(); } catch { /* ignore */ }
      try { socket?.destroy(); } catch { /* ignore */ }
      reject(error);
    };
    const onAbort = () => {
      const error = new Error('Request aborted.');
      error.code = 'ABORTED';
      fail(error);
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    let url;
    try { url = new URL(urlString); } catch { fail(new Error('Invalid Websocket URL.')); return; }
    if (!['ws:', 'wss:'].includes(url.protocol)) { fail(new Error('Unsupported Websocket URL.')); return; }
    const secure = url.protocol === 'wss:';
    const key = crypto.randomBytes(16).toString('base64');
    const requestHeaders = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': key,
      ...headers,
    };
    if (protocols.length) requestHeaders['Sec-WebSocket-Protocol'] = protocols.join(', ');
    let request;
    try {
      request = req = (secure ? https : http).request({
        protocol: secure ? 'https:' : 'http:',
        hostname: url.hostname,
        port: url.port || (secure ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: requestHeaders,
      });
    } catch {
      fail(new Error('Could not start Websocket handshake.'));
      return;
    }
    timer = setTimeout(() => {
      const error = new Error('Websocket connection timed out.');
      error.code = 'ETIMEDOUT';
      fail(error);
    }, timeoutMs);
    timer.unref?.();
    request.on('upgrade', (response, upgraded, head) => {
      if (settled) { try { upgraded.destroy(); } catch { /* ignore */ } return; }
      if (response.statusCode !== 101) {
        const error = new Error('Websocket handshake failed.');
        error.statusCode = response.statusCode;
        fail(error);
        return;
      }
      const expected = crypto.createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      if (response.headers['sec-websocket-accept'] !== expected) {
        fail(new Error('Websocket handshake failed.'));
        return;
      }
      const selected = response.headers['sec-websocket-protocol'];
      if (selected && protocols.length && !protocols.includes(selected)) {
        fail(new Error('Websocket subprotocol mismatch.'));
        return;
      }
      settled = true;
      cleanup();
      socket = upgraded;
      resolve(new WsConnection(upgraded, head));
    });
    request.on('response', response => {
      response.resume();
      if (settled) return;
      const error = new Error('Websocket handshake failed.');
      error.statusCode = response.statusCode;
      fail(error);
    });
    request.on('error', error => fail(error));
    request.end();
  });
}

function combinedTranscript(finals, segments, deltas) {
  const pick = map => [...map.values()]
    .sort((a, b) => a.order - b.order)
    .map(entry => entry.text.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
  return pick(finals) || pick(segments) || pick(deltas);
}

function runSession(ws, { pcm, sampleRate, language, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let started = false;
    let finishSent = false;
    let closedSession = false;
    let order = 0;
    let startTimer = null;
    let finishTimer = null;
    const finals = new Map();
    const segments = new Map();
    const deltas = new Map();
    const cleanup = () => {
      clearTimeout(startTimer);
      clearTimeout(finishTimer);
      signal?.removeEventListener?.('abort', onAbort);
      ws.removeListener('message', onMessage);
      ws.removeListener('close', onClose);
      ws.removeListener('error', onError);
    };
    const fail = code => {
      if (settled) return;
      settled = true;
      cleanup();
      ws.close();
      reject(new BridgeFailure(code));
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const text = combinedTranscript(finals, segments, deltas);
      ws.close();
      resolve(text);
    };
    const send = value => {
      if (!ws.sendJson(value)) fail('FAILED');
    };
    const onAbort = () => fail('FAILED');
    const onClose = () => {
      if (settled) return;
      if (closedSession) finish();
      else fail('FAILED');
    };
    const onError = () => fail('FAILED');
    const onMessage = message => {
      if (!message || typeof message !== 'object') return;
      const type = message.type;
      if (type === 'session.started') {
        if (started) return;
        started = true;
        clearTimeout(startTimer);
        void sendAudio();
        return;
      }
      if (type === 'transcript.final' || type === 'transcript.segment' || type === 'transcript.delta') {
        const target = type === 'transcript.final' ? finals : type === 'transcript.segment' ? segments : deltas;
        const id = typeof message.utterance_id === 'string' ? message.utterance_id : 'default';
        const text = typeof message.text === 'string' ? message.text.slice(0, 8192) : '';
        const sequence = Number.isFinite(message.sequence_no) ? message.sequence_no : order++;
        const previous = target.get(id);
        if (!previous || sequence >= previous.sequence) {
          target.set(id, { text, order: previous ? previous.order : sequence, sequence });
        }
        return;
      }
      if (type === 'transcript.failed') { fail('FAILED'); return; }
      if (type === 'session.error') {
        if (message.fatal === false) return;
        const code = typeof message.error?.code === 'string' ? message.error.code.toLowerCase() : '';
        fail(/auth|unauthor|token|sign.?in|login/.test(code) ? 'AUTH' : 'FAILED');
        return;
      }
      if (type === 'session.updated' && message.session?.status === 'closed') {
        closedSession = true;
        finish();
        return;
      }
      if (type === 'session.stop_requested' && !finishSent) {
        finishSent = true;
        clearTimeout(startTimer);
        send({ type: 'session.close' });
        finishTimer = setTimeout(() => fail('FAILED'), SESSION_FINISH_TIMEOUT_MS);
        finishTimer.unref?.();
      }
    };
    const sendAudio = async () => {
      try {
        for (let offset = 0; offset < pcm.length; offset += CHUNK_BYTES) {
          if (settled) return;
          if (signal?.aborted) { fail('FAILED'); return; }
          const chunk = pcm.subarray(offset, Math.min(pcm.length, offset + CHUNK_BYTES));
          send({ type: 'audio.append', audio: chunk.toString('base64') });
          if (((offset / CHUNK_BYTES) | 0) % 4 === 3) {
            await new Promise(resolve => { const timer = setTimeout(resolve, 2); timer.unref?.(); });
          }
        }
        if (settled) return;
        finishSent = true;
        clearTimeout(startTimer);
        send({ type: 'session.close' });
        finishTimer = setTimeout(() => fail('FAILED'), SESSION_FINISH_TIMEOUT_MS);
        finishTimer.unref?.();
      } catch {
        fail('FAILED');
      }
    };
    ws.on('message', onMessage);
    ws.on('close', onClose);
    ws.on('error', onError);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    startTimer = setTimeout(() => fail('FAILED'), SESSION_START_TIMEOUT_MS);
    startTimer.unref?.();
    const config = {
      input_audio_format: 'pcm16',
      sample_rate_hz: sampleRate,
      num_channels: 1,
      max_buffer_size_bytes: 4096 * 1024,
      max_utterance_duration_ms: 30_000,
      session_ttl_ms: 300_000,
      provider_mode: 'streaming_sse',
      transcript_delivery_mode: 'final_only',
      vad: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 500 },
    };
    if (typeof language === 'string' && /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(language)) {
      config.language = language;
    }
    send({
      type: 'session.start',
      dictation_session_id: crypto.randomUUID(),
      attempt_id: crypto.randomUUID(),
      client_capabilities: ['server_stop_requested'],
      config,
    });
  });
}

function classifyFailure(error) {
  if (error instanceof BridgeFailure) return error;
  if (error?.statusCode === 401 || error?.statusCode === 403) return new BridgeFailure('AUTH');
  if (error?.statusCode && [400, 404, 405, 426].includes(error.statusCode)) return error;
  if (error?.code === 'ABORTED') return new BridgeFailure('FAILED');
  return new BridgeFailure('UNAVAILABLE');
}

async function connectDictationSocket(url, options) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await openWebSocket(url, { ...options, timeoutMs: SESSION_CONNECT_TIMEOUT_MS });
    } catch (error) {
      lastError = error;
      if (options.signal?.aborted) throw error;
      const status = error?.statusCode;
      if (status && [400, 401, 403, 404, 405, 426].includes(status)) throw error;
    }
  }
  throw lastError;
}

async function transcribeWithCodex({ pcm, sampleRate, language, auth, env, signal }) {
  const base = apiBase(env);
  const headers = authHeaders(auth);
  const paths = [
    '/dictation/v2/stream?dictation_surface=composer&client_type=desktop',
    '/dictation/stream?dictation_surface=composer&client_type=desktop',
  ];
  let lastError;
  for (let index = 0; index < paths.length; index += 1) {
    let ws;
    try {
      ws = await connectDictationSocket(websocketUrl(base, paths[index]), {
        headers,
        protocols: ['chatgpt-dictation', 'codex-desktop'],
        signal,
      });
      return await runSession(ws, { pcm, sampleRate, language, signal });
    } catch (error) {
      lastError = error;
      try { ws?.close(); } catch { /* ignore */ }
      if (index === 0 && error?.statusCode && [400, 404, 405, 426].includes(error.statusCode)) continue;
      throw classifyFailure(error);
    }
  }
  throw classifyFailure(lastError);
}

async function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      error ? reject(error) : resolve(value);
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        req.resume();
        finish(new BridgeFailure('FAILED'));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks));
    const onError = () => finish(new BridgeFailure('FAILED'));
    const onAborted = () => finish(new BridgeFailure('FAILED'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

function createCodexDictationBridge({
  env = process.env,
  authReader = readCodexAuth,
  FormDataCtor = globalThis.FormData,
  RequestCtor = globalThis.Request,
} = {}) {
  const token = crypto.randomBytes(24).toString('base64url');
  let server = null;
  let listening = false;
  let stopped = false;
  let baseUrl = '';
  const active = new Set();

  function authorized(value) {
    if (typeof value !== 'string' || !value.startsWith('Bearer ')) return false;
    const supplied = Buffer.from(value.slice(7), 'utf8');
    const expected = Buffer.from(token, 'utf8');
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  async function handle(req, res) {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); }
    catch { json(res, 400, { error: { message: 'Bad request.' } }); return; }
    if (req.method !== 'POST' || url.pathname !== '/v1/audio/transcriptions') {
      json(res, 404, { error: { message: 'Not found.' } });
      return;
    }
    if (!authorized(req.headers.authorization)) {
      json(res, 401, { error: { message: 'Unauthorized.' } });
      return;
    }
    const controller = new AbortController();
    active.add(controller);
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      if (stopped) throw new BridgeFailure('UNAVAILABLE');
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BridgeFailure('FAILED');
      const body = await readRequestBody(req);
      if (!RequestCtor || !FormDataCtor) throw new BridgeFailure('UNAVAILABLE');
      const request = new RequestCtor('http://127.0.0.1/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'content-type': String(req.headers['content-type'] || '') },
        body,
      });
      const form = await request.formData();
      if (form.get('model') !== MODEL_ID) throw new BridgeFailure('FAILED');
      const file = form.get('file');
      if (!file || typeof file.arrayBuffer !== 'function' || file.size > 12 * 1024 * 1024) {
        throw new BridgeFailure('FAILED');
      }
      const { pcm, sampleRate } = parseWav(Buffer.from(await file.arrayBuffer()));
      const auth = await authReader({ env });
      if (!auth.available) {
        throw new BridgeFailure(auth.reason === 'missing' || auth.reason === 'expired' ? 'AUTH' : 'UNAVAILABLE');
      }
      const language = typeof form.get('language') === 'string' ? form.get('language').trim() : '';
      const text = await transcribeWithCodex({
        pcm, sampleRate, language, auth, env, signal: controller.signal,
      });
      if (!res.writableEnded) json(res, 200, { text });
    } catch (error) {
      if (!res.writableEnded) {
        json(res, 503, { error: { message: markerFor(error), type: 'codex_dictation_error' } });
      }
    } finally {
      active.delete(controller);
    }
  }

  async function start() {
    if (stopped) throw new Error('Codex dictation bridge is shut down.');
    if (server) return { baseUrl, token };
    server = http.createServer((req, res) => { void handle(req, res); });
    server.on('clientError', (_error, socket) => { try { socket.destroy(); } catch { /* ignore */ } });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Codex dictation bridge has no port.');
    baseUrl = `http://127.0.0.1:${address.port}/v1`;
    listening = true;
    return { baseUrl, token };
  }

  async function status() {
    if (!listening || stopped) {
      return { available: false, status: 'unavailable', message: 'Codex Desktop dictation bridge is not running.', model: MODEL_SELECTOR };
    }
    let auth;
    try { auth = await authReader({ env }); }
    catch { auth = { available: false, reason: 'error' }; }
    if (!auth.available) {
      return {
        available: false,
        status: ['missing', 'expired', 'unsupported'].includes(auth.reason) ? auth.reason : 'error',
        message: auth.message || 'Could not read the Codex sign-in. Check Codex Desktop login and try again.',
        model: MODEL_SELECTOR,
      };
    }
    return {
      available: true,
      status: 'ready',
      message: "Codex Desktop sign-in found. Experimental: audio is sent to Codex's private dictation service through OMP's local bridge.",
      model: MODEL_SELECTOR,
    };
  }

  async function shutdown() {
    if (stopped) return;
    stopped = true;
    for (const controller of active) controller.abort();
    active.clear();
    if (!server) return;
    const current = server;
    server = null;
    listening = false;
    await new Promise(resolve => {
      try { current.close(() => resolve()); } catch { resolve(); }
      try { current.closeAllConnections?.(); } catch { /* ignore */ }
      const timer = setTimeout(resolve, 1000);
      timer.unref?.();
    });
  }

  return {
    get baseUrl() { return baseUrl; },
    get token() { return token; },
    get supported() { return listening && !stopped; },
    start,
    status,
    shutdown,
  };
}

module.exports = {
  createCodexDictationBridge,
  MODEL_ID,
  MODEL_SELECTOR,
  parseWav,
  WsConnection,
  openWebSocket,
  BridgeFailure,
  PRODUCTION_BASE,
};
