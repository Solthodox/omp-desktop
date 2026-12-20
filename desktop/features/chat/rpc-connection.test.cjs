const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RpcConnection } = require('./rpc-connection.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { projectMessages } = require('../sessions/session-history.cjs');
const { createToolFeed } = require('../tools/tool-feed.cjs');

async function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp rpc connection '));
  try {
    const project = path.join(root, 'project with spaces');
    fs.mkdirSync(project);
    const executable = path.join(root, 'omp executable');
    fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.RPC_ARGV_FILE, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
process.stderr.write('PRIVATE_STDERR_SENTINEL\\n');
if (process.env.RPC_MODE === 'early') process.exit(1);
if (process.env.RPC_MODE === 'no-model') { process.stderr.write('No default model selected\\n'); process.exit(1); }
process.stdout.write(JSON.stringify({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1] }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'extension_ui_request', method: 'setWidget', id: 'widget-1' }) + '\\n');
if (process.env.RPC_MODE === 'malformed') process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'dialog-1' }) + '\\n');
if (process.env.RPC_MODE === 'overflow') process.stdout.write(JSON.stringify({ type: 'rpc_frame_error', error: 'PRIVATE_STDERR_SENTINEL' }) + '\\n');
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  while (buffer.includes('\\n')) {
    const index = buffer.indexOf('\\n');
    const command = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (process.env.RPC_MODE === 'failure') process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: 'get_state', success: false, error: 'PRIVATE_STDERR_SENTINEL' }) + '\\n');
    else process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: 'get_state', success: true, data: { sessionId: 'fixture-session', model: { provider: 'fixture', id: 'local' }, systemPrompt: 'PRIVATE_STATE_SENTINEL' } }) + '\\n');
  }
});
process.stdin.on('end', () => { fs.writeFileSync(process.env.RPC_CLOSED, 'closed'); });
`, { mode: 0o700 });
    const env = { PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'),
      RPC_ARGV_FILE: path.join(root, 'argv.json'), RPC_CLOSED: path.join(root, 'closed') };
    return await fn({ root, project, executable, env });
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
}

test('installed executable starts in the selected profile/cwd and closes by EOF', async () => {
  await fixture(async ({ project, executable, env }) => {
    const connection = new RpcConnection(executable, { cwd: project, profile: { mode: 'named', name: 'work' } }, { env });
    const result = await connection.start();
    assert.deepEqual(result, { status: 'ready', cwd: project, protocolVersion: 1, mode: 'startup',
      sessionId: 'fixture-session', model: 'fixture/local', dailyWire: false });
    assert.deepEqual(JSON.parse(fs.readFileSync(env.RPC_ARGV_FILE)), {
      argv: ['--profile', 'work', '--mode', 'rpc-ui'], cwd: project,
    });
    assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
    await connection.stop();
    assert.equal(fs.readFileSync(env.RPC_CLOSED, 'utf8'), 'closed');
    assert.equal(connection.closed, true);
  });
});

test('invalid scope never starts the child; early exit, v1 tools and framing errors fail closed', async () => {
  await fixture(async ({ project, executable, env }) => {
    const invalid = new RpcConnection(executable, { cwd: project, profile: { mode: 'named', name: '../bad' } }, { env });
    await assert.rejects(invalid.start(), /valid OMP profile/);
    assert.equal(fs.existsSync(env.RPC_ARGV_FILE), false);
    const missing = new RpcConnection(executable, { cwd: path.join(project, 'absent') }, { env });
    await assert.rejects(missing.start(), /existing project/);
    assert.equal(fs.existsSync(env.RPC_ARGV_FILE), false);
    for (const mode of ['early', 'no-model', 'malformed', 'tools', 'failure', 'overflow']) {
      fs.rmSync(env.RPC_CLOSED, { force: true });
      const connection = new RpcConnection(executable, { cwd: project, mode: mode === 'tools' ? 'tools' : 'startup' },
        { env: { ...env, RPC_MODE: mode } });
      await assert.rejects(connection.start(), error => {
        assert.equal(error.message.includes('PRIVATE_'), false);
        if (mode === 'no-model') assert.match(error.message, /No default OMP model/);
        if (mode === 'tools') assert.match(error.message, /v2/);
        return true;
      });
      assert.equal(connection.closed, true);
      if (mode !== 'early' && mode !== 'no-model') assert.equal(fs.readFileSync(env.RPC_CLOSED, 'utf8'), 'closed');
    }
  });
});

test('provider error projection shows safe status but never raw provider text', () => {
  const connection = new RpcConnection('/unused/omp', {});
  const events = [];
  connection.onTurn = event => events.push(event);
  connection.activeTurn = { tickets: new Map([['req-1', { kind: 'ordinary' }]]), pendingAdmissions: 0 };
  connection.turnFrame({ type: 'prompt_result', id: 'req-1', status: 'error', agentInvoked: true,
    sessionSettled: false, error: { httpStatus: 404, message: 'PRIVATE_SERVER_SENTINEL' } });
  connection.turnFrame({ type: 'session_settled' });
  assert.deepEqual(events.map(event => [event.kind, event.status, event.errorHint]), [
    ['result', 'error', 'Model request failed (HTTP 404). Check the selected model and provider endpoint.'],
    ['settled', 'error', 'Model request failed (HTTP 404). Check the selected model and provider endpoint.'],
  ]);
  assert.equal(connection.activeTurn, null);
  assert.equal(JSON.stringify(events).includes('PRIVATE_SERVER_SENTINEL'), false);
});

test('correlates overlapping prompt tickets and ignores stale, duplicate, and malformed outcomes', () => {
  const connection = new RpcConnection('/unused/omp', {});
  const events = [];
  connection.decoder.version = 2;
  connection.version = '19.4.5';
  connection.onTurn = event => events.push(event);
  const first = { id: 'ordinary-1', kind: 'ordinary', result: null };
  const second = { id: 'steer-2', kind: 'steer', result: null };
  connection.activeTurn = { tickets: new Map([[first.id, first], [second.id, second]]),
    pendingAdmissions: 0, quiescent: false, aborting: false, streamedMessages: new Set() };
  connection.turnFrame({ type: 'prompt_result', id: second.id, status: 'completed', sessionSettled: false });
  connection.turnFrame({ type: 'prompt_result', id: 'stale-ticket', status: 'error', sessionSettled: true });
  connection.turnFrame({ type: 'prompt_result', id: second.id, status: 'error', sessionSettled: true });
  assert.equal(connection.activeTurn.tickets.get(second.id).result.status, 'completed');
  connection.turnFrame({ type: 'message_end', messageId: 'echo-1',
    message: { role: 'user', steering: true, content: [{ type: 'text', text: 'steered input' }] } });
  connection.turnFrame({ type: 'message_end', messageId: 'echo-1',
    message: { role: 'user', steering: false, content: [{ type: 'text', text: 'duplicate' }] } });
  connection.turnFrame({ type: 'queue_update', steering: ['one', 'two'] });
  connection.turnFrame({ type: 'prompt_result', id: first.id, status: 'error', sessionSettled: true });
  assert.deepEqual(events.filter(event => ['result', 'user', 'steering-count', 'settled'].includes(event.kind))
    .map(({ kind, status, text, steered, count }) => [kind, status, text, steered, count]), [
    ['result', 'completed', undefined, undefined, undefined],
    ['user', undefined, 'steered input', true, undefined],
    ['steering-count', undefined, undefined, undefined, 2],
    ['steering-count', undefined, undefined, undefined, 0],
    ['result', 'error', undefined, undefined, undefined],
  ]);
  assert.equal(connection.activeTurn, null);

  const malformed = new RpcConnection('/unused/omp', {});
  malformed.activeTurn = { tickets: new Map([['ticket', { id: 'ticket', result: null }]]),
    pendingAdmissions: 0, quiescent: false, aborting: false, streamedMessages: new Set() };
  malformed.turnFrame({ type: 'prompt_result', id: 'ticket', status: 'unknown' });
  assert.equal(malformed.activeTurn, null);
  assert.match(malformed.failure, /invalid prompt outcome/i);
});

test('projects only public reasoning phases, clears them for tools, and hides private content', () => {
  const connection = new RpcConnection('/unused/omp', {});
  const events = [];
  connection.onTurn = event => events.push(event);
  connection.activeTurn = { tickets: new Map(), streamedMessages: new Set(), aborting: false };
  connection.toolFeed = createToolFeed();
  connection.turnFrame({ type: 'agent_start' });
  connection.turnFrame({ type: 'message_start', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL' },
  ] } });
  connection.turnFrame({ type: 'message_update', message: { role: 'assistant' }, messageId: 'reply-1',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'PRIVATE_REASONING_SENTINEL' } });
  connection.turnFrame({ type: 'message_update', message: { role: 'assistant' }, messageId: 'reply-1',
    assistantMessageEvent: { type: 'text_delta', delta: 'Visible response' } });
  connection.turnFrame({ type: 'message_update', message: { role: 'assistant', channel: 'analysis' }, messageId: 'private-1',
    assistantMessageEvent: { type: 'text_delta', delta: 'PRIVATE_CHANNEL_SENTINEL' } });
  connection.turnFrame({ type: 'thinking_start', channel: 'analysis' });
  connection.turnFrame({ type: 'thinking_start' });
  connection.turnFrame({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'read',
    args: { path: 'settings.yml', i: 'Reviewing settings scope' } });
  connection.turnFrame({ type: 'thinking_end' });
  connection.turnFrame({ type: 'message_end', messageId: 'private-1', channel: 'analysis',
    message: { role: 'assistant', content: [{ type: 'text', text: 'PRIVATE_CHANNEL_SENTINEL' }] } });
  assert.deepEqual(events, [
    { kind: 'phase', phase: 'working' },
    { kind: 'delta', messageId: 'reply-1', text: 'Visible response' },
    { kind: 'phase', phase: null },
    { kind: 'phase', phase: 'reasoning' },
    { kind: 'phase', phase: null },
    { kind: 'tool', toolCallId: 'call-1', name: 'read', intent: 'Reviewing settings scope', state: 'running',
      argumentsText: 'path: settings.yml', resultText: '', primaryTarget: 'settings.yml', progress: '' },
    { kind: 'phase', phase: 'working' },
  ]);
  assert.equal(JSON.stringify(events).includes('PRIVATE_REASONING_SENTINEL'), false);
  assert.equal(JSON.stringify(events).includes('PRIVATE_CHANNEL_SENTINEL'), false);
});

test('projects the RPC Advisor custom message from safe structured details only', () => {
  const connection = new RpcConnection('/unused/omp', {});
  const events = [];
  connection.onTurn = event => events.push(event);
  connection.frame({ type: 'message_end', message: {
    role: 'custom', customType: 'advisor', display: true, attribution: 'agent',
    content: '<advisory severity="concern">RAW_WRAPPER_SENTINEL</advisory>',
    details: { notes: [{ note: 'Check the boundary.', severity: 'concern' }] },
  } });
  assert.deepEqual(events, [{ kind: 'advisor', notes: [{ note: 'Check the boundary.', severity: 'concern' }] }]);
  assert.doesNotMatch(JSON.stringify(events), /advisory severity|RAW_WRAPPER_SENTINEL/);
  connection.frame({ type: 'message_end', channel: 'analysis', message: {
    role: 'custom', customType: 'advisor', display: true, attribution: 'agent',
    details: { notes: [{ note: 'PRIVATE_REASONING_SENTINEL' }] },
  } });
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_REASONING_SENTINEL/);
});

test('projects verified generated image bytes from live messages and saved tool results', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
  const image = { type: 'image', mimeType: 'image/png', data: png };
  const connection = new RpcConnection('/unused/omp', {});
  const events = [];
  connection.onTurn = event => events.push(event);
  connection.activeTurn = { tickets: new Map(), streamedMessages: new Set(), aborting: false };
  connection.turnFrame({ type: 'message_end', messageId: 'generated-1',
    message: { role: 'assistant', content: [image] } });
  const expected = { mimeType: 'image/png', data: png, width: 1, height: 1 };
  assert.deepEqual(events.find(event => event.kind === 'message'), {
    kind: 'message', messageId: 'generated-1', text: '', images: [expected],
  });

  connection.toolFeed = createToolFeed();
  connection.turnFrame({ type: 'tool_execution_end', toolCallId: 'generate-1', toolName: 'generate_image',
    result: { content: [image] } });
  assert.deepEqual(events.find(event => event.kind === 'tool'), {
    kind: 'tool', toolCallId: 'generate-1', name: 'generate_image', intent: '', state: 'completed',
    argumentsText: '', resultText: '', primaryTarget: '', progress: '', images: [expected],
  });
  const saved = projectMessages([{ role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    { role: 'toolResult', toolCallId: 'generate-1', toolName: 'generate_image', content: [image] }]);
  assert.deepEqual(saved.find(row => row.role === 'tool').images, [expected]);

  const refused = projectMessages([{ role: 'toolResult', toolCallId: 'bad-1', toolName: 'generate_image',
    content: [{ ...image, data: 'not-base64' }] }]);
  assert.equal(refused[0].images, undefined);
  assert.equal(refused[0].unavailableAttachments, 1);
});

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('real installed OMP answers get_state in a disposable profile and exits on EOF',
  { skip: !omp, timeout: 60000 }, async () => {
    assert.ok(path.isAbsolute(omp));
    await fixture(async ({ root, project }) => {
      writeModelFixture(root, 1);
      const env = { PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'),
        XDG_DATA_HOME: path.join(root, 'data'), XDG_CACHE_HOME: path.join(root, 'cache'),
        XDG_STATE_HOME: path.join(root, 'state'), TMPDIR: root, PI_TEST_RUNTIME: '1', CI: 'true' };
      const connection = new RpcConnection(omp, { cwd: project, profile: { mode: 'named', name: 'qa' } }, { env });
      try {
        const result = await connection.start();
        assert.equal(result.status, 'ready');
        assert.equal(result.cwd, project);
        assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
        assert.equal(result.protocolVersion, 2);
      } finally { await connection.stop(); }
      assert.equal(connection.closed, true);
    });
  });

test('an early terminal, an explicit local refusal and lost admission cannot release the wrong ticket', async () => {
  const writer = new RpcConnection('/unused/omp', {}, { version: '19.4.5' });
  const wire = [], events = [];
  writer.validated = true;
  writer.mode = 'text';
  writer.decoder.version = 2;
  writer.onTurn = event => events.push(event);
  writer.child = new EventEmitter();
  writer.child.stdin = { write: record => wire.push(JSON.parse(record)), end: () => writer.child.emit('close') };
  const ack = (request, data) => writer.frame({ type: 'response', command: request.type, id: request.id, success: true, data });
  const first = writer.prompt('ordinary');
  const parent = wire.at(-1);
  ack(parent);
  await first;
  const steering = writer.steer('selected row');
  const selected = wire.at(-1);
  assert.equal(selected.type, 'abort_and_prompt');
  writer.frame({ type: 'prompt_result', id: parent.id, status: 'aborted', sessionSettled: true, agentInvoked: true });
  writer.frame({ type: 'agent_start' });
  writer.frame({ type: 'prompt_result', id: selected.id, status: 'completed', sessionSettled: true, agentInvoked: true });
  assert.equal(events.some(event => event.settled), false);
  ack(selected);
  await steering;
  assert.equal(events.filter(event => event.settled).length, 1);
  assert.equal(writer.activeTurn, null);
  await assert.rejects(writer.steer('already settled'), /unavailable/i);
  assert.equal(wire.length, 2);

  const local = writer.prompt('local-only handling');
  ack(wire.at(-1), { agentInvoked: false });
  await assert.rejects(local, /no model turn started/);
  assert.equal(writer.activeTurn, null);

  const unknown = writer.prompt('maybe admitted');
  writer.fail('Connection disappeared after writing the prompt');
  await assert.rejects(unknown, error => error.uncertain === true);
  await assert.rejects(writer.prompt('must not write'), /connect/i);
  assert.equal(wire.length, 4);
  await writer.stop();
});

test('retry refuses a clean tail or a command that is not the installed builtin', async () => {
  const writer = new RpcConnection('/unused/omp', {}, { version: '19.4.5' });
  writer.validated = true;
  writer.mode = 'text';
  writer.decoder.version = 2;
  writer.target = { id: 'chat', identity: 'pinned' };
  writer.cwd = '/fixture';
  const written = [];
  writer.child = { stdin: { write(record) {
    const request = JSON.parse(record);
    written.push(request.type);
    queueMicrotask(() => writer.frame({ type: 'response', command: request.type, id: request.id,
      success: true, data: { commands: [{ name: 'retry', source: 'extension' }] } }));
  } } };
  await assert.rejects(writer.retry(), /failed reply changed/i);
  await assert.rejects(writer.retry('known-id'), /no available built-in/i);
  assert.deepEqual(written, ['get_available_commands']);
});

test('same-writer usage hides private fields, keeps context without stats, and discards stale reads', async () => {
  const writer = new RpcConnection('/unused/omp', {}, { version: '19.4.5' });
  writer.validated = true;
  writer.mode = 'text';
  writer.decoder.version = 2;
  writer.cwd = '/fixture/project';
  writer.target = { id: 'current', identity: 'pinned', path: '/fixture/current.jsonl', cwd: writer.cwd };
  writer.effectiveProfile = { mode: 'named', name: 'qa' };
  writer.model = { provider: 'fixture', id: 'vision' };
  const frames = [], commands = [];
  const state = { sessionId: 'current', sessionFile: writer.target.path,
    model: { ...writer.model, contextWindow: 200000, apiKey: 'PRIVATE_MODEL', baseUrl: 'https://private.invalid' },
    contextUsage: { tokens: 50000, percent: 25, contextWindow: 200000 },
    queuedMessages: { steering: ['PRIVATE_QUEUE'] }, systemPrompt: ['PRIVATE_PROMPT'],
    dumpTools: [{ schema: 'PRIVATE_SCHEMA' }], goal: { content: 'PRIVATE_GOAL' }, todoPhases: [{ text: 'PRIVATE_TODO' }] };
  const stats = { sessionId: 'current', sessionFile: writer.target.path, cost: 0.42, userMessages: 2,
    tokens: { input: 512, output: -1, reasoning: 30, cacheRead: Infinity }, premiumRequests: 0,
    credits: { cost: 1.5, committedCost: -5, acuCost: 0 },
    aiu: { nano: 1230000000, unknownCalls: 1 },
    routedModels: { 'fixture/other': 2, 'https://private.invalid': 1 }, privateText: 'PRIVATE_STATS' };
  writer.child = { stdin: { write(record) {
    const request = JSON.parse(record);
    commands.push(request.type);
    const selected = frames.shift();
    queueMicrotask(() => {
      if (selected?.stale) writer.optionEpoch++;
      writer.frame({ type: 'response', command: request.type, id: request.id, success: selected?.success ?? true, data: selected?.data });
    });
  } } };
  frames.push({ data: state }, { data: stats });
  const actual = await writer.getSessionInfo();
  assert.equal(actual.status, 'ready');
  assert.deepEqual(actual.info.context, { tokens: 50000, percent: 25, capacity: 200000 });
  assert.deepEqual(actual.info.stats.tokens, { input: 512, output: null, reasoning: 30, cacheRead: null, cacheWrite: null, total: null });
  assert.deepEqual(actual.info.stats.credits, { cost: 1.5, committedCost: null, acuCost: 0 });
  assert.deepEqual(actual.info.stats.routedModels, [{ name: 'fixture/other', count: 2 }]);
  assert.doesNotMatch(JSON.stringify(actual), /PRIVATE_|private\.invalid|\/fixture\/current\.jsonl/u);

  frames.push({ data: { ...state, contextUsage: { tokens: NaN, contextWindow: -5, percent: -1 } } }, { success: false });
  const noStats = await writer.getSessionInfo();
  assert.deepEqual(noStats.info.context, { capacity: 200000, tokens: null, percent: null });
  assert.equal(noStats.info.stats, undefined);
  frames.push({ data: state }, { data: stats, stale: true });
  assert.equal((await writer.getSessionInfo()).status, 'unavailable');
  frames.push({ data: state }, { data: { ...stats, sessionId: 'another-session' } });
  assert.equal((await writer.getSessionInfo()).status, 'unavailable');
  writer.proposed = { id: 'unaccepted' };
  assert.equal((await writer.getSessionInfo()).status, 'unavailable');
  assert.deepEqual(commands, ['get_state', 'get_session_stats', 'get_state', 'get_session_stats',
    'get_state', 'get_session_stats', 'get_state', 'get_session_stats']);
});

test('daily chat gates accept supported RPC v2 versions >= 19.4.5 and reject older versions', () => {
  const writer = new RpcConnection('/unused/omp', {}, { version: '19.4.7' });
  writer.decoder.version = 2;
  for (const version of ['19.4.5', '19.4.7', '19.4.8', '19.5.0-canary.1', '20.0.0']) {
    writer.version = version;
    assert.equal(writer.dailyWire, process.platform === 'linux' || process.platform === 'darwin');
  }
  for (const version of ['19.4.4', '19.4.3', 'invalid']) {
    writer.version = version;
    assert.equal(writer.dailyWire, false);
  }
});

test('edit branch refuses unsupported and busy writers before issuing RPC mutations', async () => {
  const writer = new RpcConnection('/unused/omp', {}, { version: '19.4.4' });
  const wire = [];
  writer.validated = true;
  writer.mode = 'text';
  writer.decoder.version = 2;
  writer.target = { id: 'source', path: '/sessions/source.jsonl', cwd: '/fixture', identity: 'pinned' };
  writer.sessionFile = writer.target.path;
  writer.cwd = '/fixture';
  writer.model = { provider: 'fixture', id: 'local' };
  writer.verifiedRevision = writer.revision;
  writer.child = { stdin: { write(record) { wire.push(JSON.parse(record)); } } };
  await assert.rejects(writer.branchForEdit({}, 'user-1', 'leaf-1', 'edited', []), /RPC v2/);
  writer.version = '19.4.7';
  writer.activeTurn = { tickets: new Map(), pendingAdmissions: 0 };
  await assert.rejects(writer.branchForEdit({}, 'user-1', 'leaf-1', 'edited', []), /idle/i);
  assert.deepEqual(wire, []);
});


test('edit branch verifies durable first and middle prefixes and hook cancellation', async () => {
  async function run(entryId, hookCancels = false, queuedMessageCount = 0, staleLeaf = false, lostAck = false) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-edit-branch-'));
    const cwd = path.join(root, 'project');
    fs.mkdirSync(cwd);
    const sourcePath = path.join(root, 'source.jsonl');
    const branchPath = path.join(root, 'branch.jsonl');
    const sourceRecords = [
      { type: 'message', id: 'user-a', parentId: null, message: { role: 'user', content: 'first' } },
      { type: 'message', id: 'assistant-a', parentId: 'user-a', message: { role: 'assistant', content: 'answer' } },
      { type: 'message', id: 'user-target', parentId: 'assistant-a', activeLeafId: 'user-target',
        message: { role: 'user', content: 'selected' } },
    ];
    const writeJournal = (file, id, records, parentSession) => fs.writeFileSync(file, [
      { type: 'session', id, version: 3, cwd, ...(parentSession && { parentSession }) },
      ...records,
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    writeJournal(sourcePath, 'source', sourceRecords);
    const stat = fs.statSync(sourcePath, { bigint: true });
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    const writer = new RpcConnection('/unused/omp', {}, { version: '19.4.5' });
    writer.validated = true;
    writer.mode = 'text';
    writer.decoder.version = 2;
    writer.cwd = cwd;
    writer.model = { provider: 'fixture', id: 'local' };
    writer.target = { id: 'source', path: sourcePath, cwd, identity };
    writer.sessionFile = sourcePath;
    writer.verifiedRevision = writer.revision;
    let current = { id: 'source', path: sourcePath, records: sourceRecords };
    writer.stop = async () => { writer.stopping = true; };
    const commands = [];
    writer.child = { stdin: { write(record) {
      const request = JSON.parse(record);
      commands.push(request.type);
      let data;
      if (request.type === 'get_state') data = {
        sessionId: current.id, sessionFile: current.path, model: writer.model, isSettled: true,
        queuedMessageCount, hasPendingAsyncWork: false,
        queuedMessages: { steering: [], followUp: [], liveSteered: false },
      };
      else if (request.type === 'get_entries') data = { leafId: staleLeaf && current.id === 'source' ?
        'different-leaf' : current.records.at(-1)?.id ?? null };
      else if (request.type === 'get_branch_messages') data = { messages: [
        { entryId: 'user-a', text: 'first' }, { entryId: 'user-target', text: 'selected' },
      ] };
      else if (request.type === 'branch') {
        if (!hookCancels) {
          const index = sourceRecords.findIndex(item => item.id === entryId);
          const prefix = sourceRecords.slice(0, index);
          writeJournal(branchPath, 'branch', prefix, sourcePath);
          current = { id: 'branch', path: branchPath, records: prefix };
        }
        data = { text: 'selected', cancelled: hookCancels };
      }
      queueMicrotask(() => writer.frame({ type: 'response', command: request.type, id: request.id,
        success: !(lostAck && request.type === 'branch'), data }));
    } } };
    try {
      const result = await writer.branchForEdit('owner', entryId, 'user-target', 'revised', []);
      return { result, commands };
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  for (const [entryId, expected] of [
    ['user-a', []],
    ['user-target', ['user-a', 'assistant-a']],
  ]) {
    const { result, commands } = await run(entryId);
    assert.equal(result.status, 'branched');
    assert.equal(result.sourceSessionId, 'source');
    assert.deepEqual(result.sourceEntryIds, ['user-a', 'assistant-a', 'user-target']);
    assert.deepEqual(result.prefixEntryIds, expected);
    assert.deepEqual(commands.filter(type => type === 'branch'), ['branch']);
    assert.equal(Object.keys(result).includes('sourcePath'), false);
    assert.equal(Object.keys(result).includes('branchPath'), false);
  }
  const canceled = await run('user-target', true);
  assert.deepEqual(canceled.result, { status: 'cancelled' });
  assert.deepEqual(canceled.commands.filter(type => type === 'branch'), ['branch']);
  await assert.rejects(run('user-target', false, 1), /Clear queued follow-ups/);
  await assert.rejects(run('user-target', false, 0, true), /branch changed|selected conversation branch changed/i);
  await assert.rejects(run('user-target', false, 0, false, true), error => error.uncertain === true);
});