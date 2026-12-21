'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { readCodexAuth } = require('./codex-auth.cjs');
const { createCodexDictationBridge } = require('./codex-dictation-bridge.cjs');
const { mapVoiceFailure, VOICE_FAILURE_TEXT } = require('../chat/voice-errors.cjs');

function syntheticJwt(claims) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.synthetic`;
}

async function writeAuth(root, { expired = false, accountId = 'acct-fixture' } = {}) {
  const dir = path.join(root, '.codex');
  await fs.mkdir(dir, { recursive: true });
  const token = syntheticJwt({
    exp: Math.floor(Date.now() / 1000) + (expired ? -60 : 3600),
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: 'plus' },
  });
  await fs.writeFile(path.join(dir, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: token, refresh_token: 'not-used-by-bridge', account_id: accountId },
    last_refresh: new Date().toISOString(),
  }));
  return token;
}

function wavFixture(samples, sampleRate = 16000) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((value, index) => data.writeInt16LE(value, index * 2));
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function serverFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function parseClientFrames(onMessage) {
  let buffer = Buffer.alloc(0);
  return chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked) {
        const mask = buffer.subarray(maskOffset, maskOffset + 4);
        for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      }
      buffer = buffer.subarray(offset + length);
      if (opcode === 0x1) onMessage(payload.toString('utf8'));
      else if (opcode === 0x8) onMessage(JSON.stringify({ type: '__close' }));
    }
  };
}

async function startMockCodex({ rejectV2 = false, transcript = ['synthetic words', 'second segment'] } = {}) {
  const seen = { sessions: [], audio: Buffer.alloc(0), headers: [], paths: [], protocols: [] };
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    seen.paths.push(req.url);
    seen.headers.push(req.headers);
    seen.protocols.push(req.headers['sec-websocket-protocol']);
    if (rejectV2 && req.url.startsWith('/dictation/v2/stream')) {
      socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      'Sec-WebSocket-Protocol: chatgpt-dictation',
      '',
      '',
    ].join('\r\n'));
    const send = value => socket.write(serverFrame(0x1, Buffer.from(JSON.stringify(value), 'utf8')));
    let sequence = 0;
    const onMessage = text => {
      const message = JSON.parse(text);
      if (message.type === '__close') { socket.end(); return; }
      if (message.type === 'session.start') {
        seen.sessions.push(message);
        send({ type: 'session.started', frame_rtt_supported: false, sequence_no: ++sequence,
          session: { session_id: 's1', status: 'active', config: { provider_mode: 'streaming_sse', transcript_delivery_mode: 'final_only' } } });
      } else if (message.type === 'audio.append') {
        seen.audio = Buffer.concat([seen.audio, Buffer.from(message.audio, 'base64')]);
      } else if (message.type === 'session.close') {
        transcript.forEach((text, index) => send({
          type: 'transcript.final', sequence_no: ++sequence, utterance_id: `u${index + 1}`, revision: 1, text,
        }));
        send({ type: 'session.updated', sequence_no: ++sequence,
          session: { session_id: 's1', status: 'closed', config: { provider_mode: 'streaming_sse', transcript_delivery_mode: 'final_only' } } });
      }
    };
    socket.on('data', parseClientFrames(onMessage));
    socket.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, seen,
    close: () => new Promise(resolve => {
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
      server.close(() => resolve());
    }),
  };
}

async function upload(bridge, wav, { token = bridge.token, model = 'codex-dictation', language = 'en' } = {}) {
  const form = new FormData();
  form.append('file', new File([wav], 'dictation.wav', { type: 'audio/wav' }));
  form.append('model', model);
  form.append('response_format', 'json');
  form.append('language', language);
  return fetch(`${bridge.baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    body: form,
  });
}

test('synthetic Codex auth is read-only and reports missing, expired, unsupported and ready states', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-codex-auth-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const missing = await readCodexAuth({ env: { HOME: root } });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'missing');
  await writeAuth(root, { expired: true });
  const expired = await readCodexAuth({ env: { HOME: root } });
  assert.equal(expired.available, false);
  assert.equal(expired.reason, 'expired');
  const token = await writeAuth(root);
  const ready = await readCodexAuth({ env: { HOME: root } });
  assert.equal(ready.available, true);
  assert.equal(ready.accountId, 'acct-fixture');
  assert.equal(ready.accessToken, token);
  assert.doesNotMatch(JSON.stringify(ready), /refresh/);
});

test('bridge translates multipart WAV to the Codex dictation WebSocket and returns fixed transcript text', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-codex-bridge-'));
  const token = await writeAuth(root);
  const codex = await startMockCodex();
  const bridge = createCodexDictationBridge({ env: { HOME: root, CODEX_API_BASE_URL: codex.base } });
  t.after(async () => { await bridge.shutdown(); await codex.close(); await fs.rm(root, { recursive: true, force: true }); });
  await bridge.start();
  const status = await bridge.status();
  assert.equal(status.available, true);
  assert.equal(status.model, 'omp-codex-dictation/codex-dictation');
  assert.doesNotMatch(JSON.stringify(status), new RegExp(token.slice(-24)));
  const pcmSamples = [0, 100, -100, 3200, -3200, 12000];
  const wav = wavFixture(pcmSamples);
  const response = await upload(bridge, wav);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.text, 'synthetic words second segment');
  assert.equal(codex.seen.paths[0], '/dictation/v2/stream?dictation_surface=composer&client_type=desktop');
  assert.equal(codex.seen.headers[0].authorization, `Bearer ${token}`);
  assert.equal(codex.seen.headers[0]['chatgpt-account-id'], 'acct-fixture');
  assert.equal(codex.seen.headers[0].originator, 'codex_desktop');
  assert.match(codex.seen.protocols[0], /chatgpt-dictation/);
  assert.match(codex.seen.protocols[0], /codex-desktop/);
  assert.equal(codex.seen.sessions[0].type, 'session.start');
  assert.equal(codex.seen.sessions[0].config.input_audio_format, 'pcm16');
  assert.equal(codex.seen.sessions[0].config.sample_rate_hz, 16000);
  assert.equal(codex.seen.sessions[0].config.num_channels, 1);
  assert.equal(codex.seen.sessions[0].config.transcript_delivery_mode, 'final_only');
  assert.equal(codex.seen.sessions[0].config.language, 'en');
  assert.equal(codex.seen.audio.equals(wav.subarray(44)), true);
});

test('bridge refuses non-loopback URL overrides and treats auth/upstream failures as fixed markers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-codex-fallback-'));
  const codex = await startMockCodex({ rejectV2: true, transcript: ['legacy words'] });
  const bridge = createCodexDictationBridge({ env: { HOME: root, CODEX_API_BASE_URL: codex.base } });
  t.after(async () => { await bridge.shutdown(); await codex.close(); await fs.rm(root, { recursive: true, force: true }); });
  await bridge.start();
  const wav = wavFixture([1, 2, 3]);
  let response = await upload(bridge, wav);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.message, 'OMP_CODEX_DICTATION_AUTH');
  await writeAuth(root, { expired: true });
  response = await upload(bridge, wav);
  assert.equal((await response.json()).error.message, 'OMP_CODEX_DICTATION_AUTH');
  await writeAuth(root);
  response = await upload(bridge, wav);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, 'legacy words');
  assert.equal(codex.seen.paths.at(-1), '/dictation/stream?dictation_surface=composer&client_type=desktop');
  const denied = await fetch(`${bridge.baseUrl}/audio/transcriptions`, { method: 'POST' });
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error.message, 'Unauthorized.');
  const badModel = await upload(bridge, wav, { model: 'other' });
  assert.equal(badModel.status, 503);
  assert.equal((await badModel.json()).error.message, 'OMP_CODEX_DICTATION_FAILED');
  const unsafeBridge = createCodexDictationBridge({ env: { HOME: root, CODEX_API_BASE_URL: 'https://evil.example/v1' } });
  t.after(() => unsafeBridge.shutdown());
  await unsafeBridge.start();
  const unsafe = await upload(unsafeBridge, wav);
  assert.equal(unsafe.status, 503);
  assert.equal((await unsafe.json()).error.message, 'OMP_CODEX_DICTATION_UNAVAILABLE');
});

test('bridge markers map to fixed composer guidance without exposing upstream text', () => {
  assert.equal(mapVoiceFailure('dictation_stop', 'transcription API error (503): OMP_CODEX_DICTATION_AUTH'), VOICE_FAILURE_TEXT.codexAuth);
  assert.equal(mapVoiceFailure('dictation_stop', 'OMP_CODEX_DICTATION_UNAVAILABLE'), VOICE_FAILURE_TEXT.codexUnavailable);
  assert.equal(mapVoiceFailure('dictation_stop', 'OMP_CODEX_DICTATION_FAILED'), VOICE_FAILURE_TEXT.codexUnavailable);
});

test('real installed OMP loads the Desktop Codex extension and transcribes synthetic WAV through the bridge', {
  skip: !path.isAbsolute(process.env.OMP_DESKTOP_TEST_CLI || '') && 'Set OMP_DESKTOP_TEST_CLI to the installed OMP 19.6.1 binary.',
  timeout: 40000,
}, async t => {
  const omp = process.env.OMP_DESKTOP_TEST_CLI;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-codex-omp-'));
  const home = path.join(root, 'home');
  const agent = path.join(home, '.omp', 'agent');
  await fs.mkdir(agent, { recursive: true });
  await writeAuth(root, { accountId: 'acct-omp-fixture' });
  const authDir = path.join(home, '.codex');
  await fs.mkdir(authDir, { recursive: true });
  await fs.copyFile(path.join(root, '.codex', 'auth.json'), path.join(authDir, 'auth.json'));
  const codex = await startMockCodex({ transcript: ['omp synthetic transcript'] });
  const bridge = createCodexDictationBridge({ env: { HOME: home, CODEX_API_BASE_URL: codex.base } });
  await bridge.start();
  const env = {
    HOME: home, PATH: '/usr/bin:/bin', USERPROFILE: home, CI: '1', OMP_SKIP_SETUP: '1',
    OMP_AUTH_ENCRYPT: '0', OMP_OFFLINE: '1', OPENROUTER_API_KEY: 'fixture-key-never-use', PI_NO_TITLE: '1',
    OMP_DESKTOP_CODEX_DICTATION_URL: bridge.baseUrl, OMP_DESKTOP_CODEX_DICTATION_TOKEN: bridge.token,
  };
  for (const key of ['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'TMPDIR']) {
    env[key] = path.join(root, key);
    await fs.mkdir(env[key], { recursive: true, mode: 0o700 });
  }
  t.after(async () => { await bridge.shutdown(); await codex.close(); await fs.rm(root, { recursive: true, force: true }); });
  await fs.writeFile(path.join(agent, 'config.yml'), 'stt:\n  enabled: true\nmodelRoles:\n  dictation: omp-codex-dictation/codex-dictation\n');
  const verify = path.join(root, 'verify.mjs');
  await fs.writeFile(verify, `import fs from 'node:fs';
    import { transcribeAudio } from '@oh-my-pi/pi-ai/transcription';
    import { roleCandidatePool } from '@oh-my-pi/pi-coding-agent/config/model-roles';
    import { resolveRoleChain } from '@oh-my-pi/pi-coding-agent/config/model-resolver';
    export default function(api) {
      api.on('session_start', async (_, ctx) => {
        let result = 'failed';
        try {
          const registry = ctx.modelRegistry, settings = ctx.settings || api.pi.settings;
          const pool = roleCandidatePool('dictation', settings, registry);
          const selected = resolveRoleChain('dictation', settings, pool)[0]?.model;
          if (!selected) throw Error('no selected dictation model');
          if (selected.provider !== 'omp-codex-dictation' || selected.id !== 'codex-dictation' ||
              selected.api !== 'openai-transcriptions') throw Error('wrong selected model: ' + JSON.stringify({ provider: selected.provider, id: selected.id, api: selected.api }));
          if (selected.baseUrl !== ${JSON.stringify(bridge.baseUrl)}) throw Error('wrong baseUrl: ' + selected.baseUrl);
          const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000', 'hex');
          const reply = await transcribeAudio(selected, { audio: wav, mimeType: 'audio/wav', fileName: 'fixture.wav', responseFormat: 'json' }, {
            apiKey: registry.resolver(selected), fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
          });
          result = reply.text === 'omp synthetic transcript' ? 'ok' : 'mismatch';
        } catch (error) { result = 'failed:' + (error && error.message ? error.message : String(error)); }
        fs.writeSync(3, result + '\\n');
      });
    }`);
  const actualExtension = path.resolve(__dirname, 'codex-dictation-extension.mjs');
  const child = spawn(omp, ['--no-session', '--offline', '--mode', 'rpc', '--no-ui', '--no-prewalk', '--no-skills',
    '--no-rules', '--no-context-files', '--no-lsp', '--extension', actualExtension, '--extension', verify],
  { cwd: root, env, stdio: ['pipe', 'ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  try {
    const result = await Promise.race([once(child.stdio[3], 'data').then(([buffer]) => String(buffer).trim()), closed.then(() => 'closed')]);
    assert.equal(result, 'ok', stderr);
    assert.equal(codex.seen.sessions.length, 1);
    assert.equal(codex.seen.headers[0]['chatgpt-account-id'], 'acct-omp-fixture');
    assert.equal(codex.seen.audio.length, 2);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await closed;
  }
});
