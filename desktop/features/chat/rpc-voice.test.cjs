'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { RpcConnection } = require('./rpc-connection.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function harness(t, handler = () => ({})) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp rpc voice '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const connection = new RpcConnection('/unused/omp', { cwd: dir }, { version: '19.6.1' });
  connection.decoder.version = 2;
  connection.version = '19.6.1';
  connection.mode = 'tools';
  connection.validated = true;
  connection.cwd = dir;
  connection.target = { id: 'fixture-session', path: path.join(dir, 'fixture-session.jsonl'), cwd: dir, identity: undefined };
  connection.sessionFile = connection.target.path;
  connection.model = { provider: 'fixture', id: 'local' };
  connection.revision = 0;
  connection.verifiedRevision = 0;
  const commands = [];
  const frames = [];
  connection.onVoice = frame => frames.push(frame);
  connection.stop = async () => { connection.closed = true; };
  connection.child = {
    once() {},
    stdin: {
      write(line) {
        const command = JSON.parse(line);
        commands.push(command);
        queueMicrotask(() => {
          if (command.type === 'get_state') {
            connection.frame({
              type: 'response', id: command.id, command: 'get_state', success: true,
              data: {
                sessionId: 'fixture-session', sessionFile: connection.target.path,
                messageCount: 0, isSettled: true,
                queuedMessageCount: 0, queuedMessages: { steering: [], followUp: [], liveSteered: 0 },
                hasPendingAsyncWork: false, model: { provider: 'fixture', id: 'local' },
              },
            });
            return;
          }
          const custom = handler(command, connection) || {};
          if (custom.handled) return;
          const data = custom.data;
          connection.frame({
            type: 'response', id: command.id, command: command.type,
            success: custom.success !== false,
            ...(custom.success === false ? { error: custom.error || '', ...(custom.code && { code: custom.code }) } : {}),
            ...(data !== undefined ? { data } : {}),
          });
        });
        return true;
      },
    },
  };
  return { connection, commands, frames, dir };
}

test('voice command failures map to fixed guidance and never expose raw wire text', async t => {
  let raw = 'PRIVATE_ENDPOINT_SENTINEL http://127.0.0.1:9999?token=SECRET_BODY';
  const { connection, frames } = harness(t, command => {
    if (command.type === 'live_start') {
      if (raw.includes('Unknown command')) return { success: false, error: `Unknown command: ${command.type}` };
      if (raw.includes('microphone')) return { success: false, error: raw };
      connection.frame({ type: 'live_end', error: raw });
      return { success: false, error: raw };
    }
    if (command.type === 'live_mute') return { success: false, error: 'No live session is active' };
    if (command.type === 'dictation_start') {
      if (raw.includes('microphone')) {
        connection.frame({ type: 'dictation_end', captureId: command.captureId, error: raw, text: '' });
      }
      return { success: false, error: raw };
    }
    return { data: undefined };
  });

  raw = 'Unknown command: live_start';
  await assert.rejects(connection.startLive(), /does not support OMP Live voice/);
  raw = 'PRIVATE_ENDPOINT_SENTINEL http://127.0.0.1:9999?token=SECRET_BODY';
  await assert.rejects(connection.startLive(), error => {
    assert.match(error.message, /Live endpoint/);
    assert.doesNotMatch(error.message, /PRIVATE_ENDPOINT_SENTINEL|SECRET_BODY|127\.0\.0\.1/);
    return true;
  });
  raw = '401 Unauthorized PRIVATE_PROVIDER_BODY';
  await assert.rejects(connection.startLive(), error => {
    assert.match(error.message, /\/login openai-codex/);
    assert.match(error.message, /not `codex login`/);
    assert.doesNotMatch(error.message, /PRIVATE_PROVIDER_BODY/);
    return true;
  });
  raw = 'live.endpoint refused PRIVATE_URL_PRIVATE';
  await assert.rejects(connection.startLive(), /Could not connect to the configured Live endpoint/);
  raw = 'Codex live signaling failed (429): {"error":{"type":"usage_limit_reached","message":"PRIVATE_QUOTA_BODY"}}';
  await assert.rejects(connection.startLive(), error => {
    assert.match(error.message, /voice usage limit reached/);
    assert.doesNotMatch(error.message, /PRIVATE_QUOTA_BODY|usage_limit_reached|429/);
    return true;
  });
  assert.equal(connection._voiceState.live.stage, 'idle');
  raw = 'live.endpoint refused PRIVATE_URL_PRIVATE';
  await assert.rejects(connection.startLive(), /Could not connect to the configured Live endpoint/);
  raw = 'Speech-to-text is disabled. Enable it in settings: stt.enabled';
  await assert.rejects(connection.startDictation('capture-1'), /stt\.enabled/);
  raw = 'microphone permission denied PRIVATE_DEVICE';
  await assert.rejects(connection.startDictation('capture-2'), error => {
    assert.match(error.message, /microphone or audio device/);
    assert.doesNotMatch(error.message, /PRIVATE_DEVICE/);
    return true;
  });
  assert.equal(connection._voiceState.live.stage, 'idle');
  assert.equal(connection._voiceState.dictation.stage, 'idle');
  assert.equal(JSON.stringify(frames).includes('PRIVATE_'), false);
});

test('terminal frames are bounded and mapped before reaching onVoice', async t => {
  const { connection, frames } = harness(t, command => {
    if (command.type === 'live_start') {
      connection.frame({ type: 'live_phase', phase: 'connecting' });
      connection.frame({ type: 'live_phase', phase: 'listening' });
      connection.frame({ type: 'live_phase', phase: 'not-a-phase' });
      connection.frame({ type: 'live_levels', input: 1.7, output: -0.3 });
      connection.frame({ type: 'live_levels', input: 'bad', output: 0 });
      connection.frame({ type: 'live_transcript', role: 'user', turn: 0, text: 'x'.repeat(9000), final: false });
      connection.frame({ type: 'live_transcript', role: 'system', turn: 0, text: 'ignored', final: true });
      return { data: { voice: 'sol' } };
    }
    return {};
  });
  const started = await connection.startLive();
  assert.deepEqual(started, { status: 'ready', voice: 'sol' });
  assert.deepEqual(frames.filter(frame => frame.type === 'live_phase').map(frame => frame.phase), ['connecting', 'listening']);
  assert.deepEqual(frames.filter(frame => frame.type === 'live_levels'), [{ type: 'live_levels', input: 1, output: 0 }]);
  const transcript = frames.find(frame => frame.type === 'live_transcript');
  assert.equal(transcript.text.length, 8192);
  assert.equal(frames.some(frame => frame.text === 'ignored'), false);
  connection.frame({ type: 'live_end', error: 'unauthorized PRIVATE_AUTH_SENTINEL' });
  const end = frames.find(frame => frame.type === 'live_end');
  assert.match(end.error, /\/login openai-codex/);
  assert.doesNotMatch(end.error, /PRIVATE_AUTH_SENTINEL/);
});

test('stop during pending start cancels it and overlapping starts wait for terminal drain', async t => {
  let releaseStart;
  let active = false;
  let allowStart = false;
  const { connection, commands, frames } = harness(t, command => {
    if (command.type === 'live_start') {
      if (active) return { success: false, error: 'A live session is already active' };
      if (allowStart) return { data: { voice: 'sol' } };
      return { handled: true, pending: true };
    }
    if (command.type === 'live_stop') {
      active = false;
      connection.frame({ type: 'live_end' });
      return { data: undefined };
    }
    return {};
  });
  // Patch the pending live_start to stay unresolved until we settle it.
  const originalWrite = connection.child.stdin.write;
  let startCommand;
  connection.child.stdin.write = function write(line) {
    const command = JSON.parse(line);
    if (command.type === 'live_start') {
      startCommand = command;
      commands.push(command);
      return true;
    }
    return originalWrite.call(this, line);
  };
  const starting = connection.startLive();
  await delay(20);
  assert.ok(startCommand, 'live_start was dispatched');
  const stopping = connection.stopLive();
  assert.equal(commands.filter(command => command.type === 'live_stop').length, 1);
  // Terminal arrives before the pending start response and stop response.
  await delay(10);
  connection.frame({
    type: 'response', id: startCommand.id, command: 'live_start', success: false, error: 'Live voice stopped before it connected',
  });
  await assert.rejects(starting, /stopped before it connected/);
  const stopped = await stopping;
  assert.equal(stopped.status, 'stopped');
  assert.equal(frames.some(frame => frame.type === 'live_end'), true);
  // A new start is allowed after both the response and terminal drain.
  active = false;
  allowStart = true;
  connection.child.stdin.write = originalWrite;
  const again = await connection.startLive();
  assert.equal(again.status, 'ready');
});

test('live stop response before terminal keeps the writer busy until live_end arrives', async t => {
  let stage = 0;
  const { connection, commands } = harness(t, command => {
    if (command.type === 'live_start') return { data: { voice: 'sol' } };
    if (command.type === 'live_stop') { stage += 1; return { data: undefined }; }
    return {};
  });
  await connection.startLive();
  const stopping = connection.stopLive();
  assert.equal((await stopping).status, 'stopped');
  await assert.rejects(connection.startLive(), /Another OMP voice or dictation session is active/);
  assert.equal(commands.filter(command => command.type === 'live_stop').length, 1);
  connection.frame({ type: 'live_end' });
  const restarted = await connection.startLive();
  assert.equal(restarted.status, 'ready');
});

test('unacknowledged stop disconnects only this writer and reports a fixed message', async t => {
  const { connection } = harness(t, command => {
    if (command.type === 'live_start') return { data: { voice: 'sol' } };
    if (command.type === 'live_stop') return { success: false, error: 'PRIVATE_STOP_DETAIL' };
    return {};
  });
  await connection.startLive();
  let stopped = 0;
  connection.stop = async () => { stopped += 1; };
  await assert.rejects(connection.stopLive(), error => {
    assert.match(error.message, /did not confirm that Live voice stopped/i);
    assert.doesNotMatch(error.message, /PRIVATE_STOP_DETAIL/);
    return true;
  });
  assert.equal(stopped, 1);
  assert.match(connection.failure, /Disconnected this chat/);
});

test('mute updates only on acknowledged data and failed mute leaves the previous state', async t => {
  let failMute = false;
  const { connection } = harness(t, command => {
    if (command.type === 'live_start') return { data: { voice: 'sol' } };
    if (command.type === 'live_mute') {
      if (failMute) return { success: false, error: 'PRIVATE_MUTE_BODY http://secret' };
      return { data: { muted: command.muted } };
    }
    return {};
  });
  await connection.startLive();
  assert.deepEqual(await connection.muteLive(true), { status: 'ready', muted: true });
  failMute = true;
  await assert.rejects(connection.muteLive(false), error => {
    assert.doesNotMatch(error.message, /PRIVATE_MUTE_BODY|http:\/\/secret/);
    assert.match(error.message, /OMP Live failed|another|active/i);
    return true;
  });
  assert.equal(connection._voiceState.live.muted, true);
});

test('dictation previews are replaced, foreign ids ignored and terminal text is emitted once', async t => {
  let startCommand;
  const { connection, frames, commands } = harness(t, command => {
    if (command.type === 'dictation_start') {
      startCommand = command;
      connection.frame({ type: 'dictation_state', captureId: command.captureId, state: 'starting' });
      connection.frame({ type: 'dictation_state', captureId: 'other', state: 'recording' });
      connection.frame({ type: 'dictation_state', captureId: command.captureId, state: 'recording' });
      connection.frame({ type: 'dictation_transcript', captureId: 'other', text: 'FOREIGN' });
      connection.frame({ type: 'dictation_transcript', captureId: command.captureId, text: 'replace me' });
      connection.frame({ type: 'dictation_transcript', captureId: command.captureId, text: 'new preview' });
      return { data: undefined };
    }
    if (command.type === 'dictation_stop') {
      connection.frame({ type: 'dictation_end', captureId: startCommand.captureId, text: 'one final' });
      connection.frame({ type: 'dictation_end', captureId: startCommand.captureId, text: 'duplicate' });
      return { data: { text: 'one final' } };
    }
    return {};
  });
  const started = await connection.startDictation('capture-uuid');
  assert.equal(started.status, 'ready');
  assert.equal(commands.filter(command => command.type === 'dictation_start').length, 1);
  assert.deepEqual(frames.filter(frame => frame.type === 'dictation_transcript').map(frame => frame.text), ['replace me', 'new preview']);
  const previews = frames.filter(frame => frame.type === 'dictation_transcript');
  assert.equal(previews.some(frame => frame.text === 'FOREIGN'), false);
  const result = await connection.stopDictation();
  assert.deepEqual(result, { status: 'ready', text: 'one final' });
  assert.deepEqual(frames.filter(frame => frame.type === 'dictation_end').map(frame => frame.text), ['one final']);
  // The terminal and command drained, so a new capture is allowed.
  const next = await connection.startDictation('capture-2');
  assert.equal(next.status, 'ready');
});

test('dictation cancel during pending start sends stop and reports cancellation', async t => {
  let captureId;
  const { connection, commands, frames } = harness(t, command => {
    if (command.type === 'dictation_stop') {
      connection.frame({ type: 'dictation_end', captureId, text: '' });
      return { data: { text: '' } };
    }
    return {};
  });
  const original = connection.child.stdin.write;
  let startCommand;
  connection.child.stdin.write = function write(line) {
    const command = JSON.parse(line);
    if (command.type === 'dictation_start') {
      commands.push(command);
      startCommand = command;
      captureId = command.captureId;
      return true;
    }
    return original.call(this, line);
  };
  const starting = connection.startDictation('pending-capture');
  for (let i = 0; i < 100 && !startCommand; i += 1) await delay(5);
  assert.ok(startCommand, 'dictation_start was dispatched');
  const stopping = connection.stopDictation();
  assert.equal(commands.filter(command => command.type === 'dictation_stop').length, 1);
  connection.frame({
    type: 'response', id: startCommand.id, command: 'dictation_start', success: false, error: 'Dictation start cancelled',
  });
  await assert.rejects(starting, /stopped before recording/);
  assert.equal((await stopping).status, 'ready');
  assert.equal(frames.filter(frame => frame.type === 'dictation_end').length, 1);
});

test('call prompt ownership, steering and invalidating tags on unrelated input', async t => {
  let pendingPrompt;
  const { connection, commands } = harness(t, command => {
    if (command.type === 'prompt') {
      if (pendingPrompt) {
        pendingPrompt = command;
        return { handled: true };
      }
      return { data: { agentInvoked: true } };
    }
    if (command.type === 'abort_and_prompt') return { data: { agentInvoked: true } };
    if (command.type === 'abort_and_restore_queue') return { data: { steering: [], followUp: [], truncated: false, imagesDropped: false } };
    return {};
  });
  await connection.promptFromCall('first from call', 'call-a');
  assert.equal(connection.activeTurn.callId, 'call-a');
  assert.equal(commands.some(command => command.type === 'prompt' && command.message === 'first from call'), true);
  await assert.rejects(connection.promptFromCall('other call', 'call-b'), /something else/);
  assert.equal(connection.activeTurn.callId, 'call-a');
  // An unrelated main steer replaces ownership and invalidates the call tag.
  await connection.steer('main typed steer');
  assert.equal(connection.activeTurn.callId, undefined);
  assert.equal(connection.activeTurn.liveEpoch, undefined);
  assert.equal(commands.at(-1).type, 'abort_and_prompt');
  await assert.rejects(connection.promptFromCall('late call text', 'call-a'), /something else/);
  // A new call prompt is plain ordinary text and rejects slash commands.
  connection.activeTurn = null;
  await assert.rejects(connection.promptFromCall('/live', 'call-c'), /slash commands/);
  await assert.rejects(connection.promptFromCall('x'.repeat(10001), 'call-c'), /max 10000/);
});

test('call-owned steering keeps ownership and abort during pending admission latches to the same turn', async t => {
  let prompts = 0;
  const { connection, commands } = harness(t, command => {
    if (command.type === 'prompt') {
      prompts += 1;
      if (prompts === 1) return { data: { agentInvoked: true } };
      return { handled: true, pending: true };
    }
    if (command.type === 'abort_and_prompt') return { data: { agentInvoked: true } };
    if (command.type === 'abort_and_restore_queue') return { data: { steering: [], followUp: [], truncated: false, imagesDropped: false } };
    return {};
  });
  await connection.promptFromCall('start work', 'call-x');
  assert.equal(connection.activeTurn.callId, 'call-x');
  await connection.promptFromCall('steer this call', 'call-x');
  assert.equal(connection.activeTurn.callId, 'call-x');
  assert.equal(commands.at(-1).type, 'abort_and_prompt');
  // Now make the next call-owned prompt pending and latch an abort.
  connection.activeTurn = null;
  const originalWrite = connection.child.stdin.write;
  let startId;
  connection.child.stdin.write = function write(line) {
    const command = JSON.parse(line);
    if (command.type === 'prompt' && !startId) {
      commands.push(command);
      startId = command.id;
      return true;
    }
    return originalWrite.call(this, line);
  };
  const sending = connection.promptFromCall('slow admission', 'call-y');
  for (let i = 0; i < 100 && !startId; i += 1) await delay(5);
  assert.ok(startId);
  const latched = await connection.abortTurn();
  assert.deepEqual(latched, { status: 'aborting' });
  assert.equal(commands.some(command => command.type === 'abort_and_restore_queue'), false);
  connection.frame({ type: 'response', id: startId, command: 'prompt', success: true, data: { agentInvoked: true } });
  assert.equal((await sending).status, 'admitted');
  for (let i = 0; i < 20 && !commands.some(command => command.type === 'abort_and_restore_queue' && commands.indexOf(command) > commands.findIndex(item => item.id === startId)); i += 1) {
    await delay(10);
  }
  assert.equal(commands.some(command => command.type === 'abort_and_restore_queue'), true);
});

test('only a real live-delegation custom message projects once and marks a live autonomous turn', async t => {
  const { connection } = harness(t, t => ({ data: undefined }));
  const events = [];
  connection.onTurn = update => events.push(update);
  // Arbitrary autonomous work before any live epoch is not call-owned.
  connection.turnFrame({ type: 'agent_start' });
  assert.equal(connection.activeTurn.autonomous, true);
  assert.equal(connection.activeTurn.liveEpoch, undefined);
  connection.turnFrame({ type: 'agent_end' });
  connection.turnFrame({ type: 'session_settled' });
  assert.equal(connection.activeTurn, null);
  // No live voice epoch: a stray custom message is ignored.
  connection.turnFrame({
    type: 'message_start', messageId: 'stray',
    message: { role: 'custom', customType: 'live-delegation', attribution: 'agent', display: true, content: 'stray request' },
  });
  assert.equal(events.some(event => event.kind === 'live-delegation'), false);
  connection._voiceState.live.stage = 'active';
  connection._voiceState.live.epoch = 3;
  const delegation = {
    role: 'custom', customType: 'live-delegation', attribution: 'agent', display: true,
    content: 'fixture computer observe',
  };
  connection.turnFrame({ type: 'message_start', messageId: 'live-msg-1', message: delegation });
  connection.turnFrame({ type: 'message_end', messageId: 'live-msg-1', message: delegation });
  assert.deepEqual(events.filter(event => event.kind === 'live-delegation').map(event => event.text), ['fixture computer observe']);
  connection.turnFrame({ type: 'agent_start' });
  assert.equal(connection.activeTurn.liveEpoch, 3);
  assert.equal(connection.activeTurn.autonomous, true);
  // Wrong attribution/type is not treated as a live delegation.
  connection.turnFrame({ type: 'message_start', messageId: 'fake',
    message: { role: 'custom', customType: 'other', attribution: 'agent', display: true, content: 'fake' } });
  assert.equal(events.filter(event => event.kind === 'live-delegation').length, 1);
});
