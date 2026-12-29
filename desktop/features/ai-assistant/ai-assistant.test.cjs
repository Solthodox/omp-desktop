'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  computeGrantDigest,
  fingerprintWorkspace,
  getAssistantPrefs,
  saveAssistantPrefs,
  clearRememberedGrant,
  prefsPath,
} = require('./preferences.cjs');
const {
  TOOL_DEFINITIONS,
  validateToolCall,
  projectMcpResult,
  MAX_MCP_TEXT_BYTES,
} = require('./tools.cjs');
const { createAssistantHost } = require('./host.cjs');
const {
  createAssistantWorkspaces,
  disambiguateProjectLabels,
  hasDotGitComponent,
  projectHistoryMessages,
} = require('./workspaces.cjs');
const { createCodexDotComputerHost } = require('../codex-dot/dot-computer-host.cjs');
const { createCodexDotHost } = require('../codex-dot/dot-host.cjs');
const { getCodexDotPrefs, updateCodexDotPrefs } = require('../codex-dot/preferences.cjs');
const { createChatWindows } = require('../workspace/chat-windows.cjs');
const { createWorkspaceShellHost, createAnsiStripper, shellLaunch } = require('../workspace/shell-host.cjs');
const { validateAskAnswers } = require('../tools/rpc-dialogs.cjs');
const { eligible: eligibleReportedChanges } = require('../tools/reported-changes.js');
const { isCredentialedUrl, redactSnapshotUrl } = require('../browser/browser-surface.cjs');
const { mcpPost } = require('../../test/helpers/dot-fixture.cjs');

const BINDING_A = 'a'.repeat(64);
const BINDING_B = 'b'.repeat(64);
const SCOPE_A = '1'.repeat(64);
const SCOPE_B = '2'.repeat(64);

function makeTempDir(t, prefix = 'omp-ai-assistant-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('ai-assistant preferences store digest-only Remember entries with mode 0600 and treat corrupt data as off', async t => {
  const dir = makeTempDir(t);
  assert.deepEqual(await getAssistantPrefs(dir), { remember: null });

  const digest = computeGrantDigest({ providerId: 'dot', binding: BINDING_A, scopeKey: SCOPE_A });
  const fp = fingerprintWorkspace(SCOPE_A, '/tmp/example-project');
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.match(fp, /^[0-9a-f]{64}$/);

  const saved = await saveAssistantPrefs(dir, { remember: { digest, customWorkspaces: [fp, 'not-a-hex-digest'] } });
  assert.deepEqual(saved, { remember: { digest, customWorkspaces: [fp] } });
  const file = prefsPath(dir);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const raw = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /example-project/);
  assert.deepEqual(await getAssistantPrefs(dir), { remember: { digest, customWorkspaces: [fp] } });

  // Corrupt JSON -> safely off
  fs.writeFileSync(file, '{corrupt');
  assert.deepEqual(await getAssistantPrefs(dir), { remember: null });

  await clearRememberedGrant(dir);
  assert.deepEqual(await getAssistantPrefs(dir), { remember: null });
});

test('tools schema validation enforces closed shapes, plain text bounds, requestKey, and 64 KiB projection without cutting questions', () => {
  assert.equal(TOOL_DEFINITIONS.length, 21);
  assert.ok(TOOL_DEFINITIONS.some(tool => tool.name === 'omp_commands'));
  const names = TOOL_DEFINITIONS.map(d => d.name);
  assert.ok(names.includes('omp_projects'));
  assert.ok(names.includes('omp_send'));
  assert.ok(names.includes('omp_wait'));
  assert.ok(names.includes('omp_browser'));
  assert.ok(names.includes('omp_audit'));
  const defaultSnap = validateToolCall('omp_browser', { chatId: 'cht_1', action: 'snapshot' });
  assert.equal(defaultSnap.ok, true);
  assert.equal(defaultSnap.params.source, 'manual');
  assert.equal(validateToolCall('omp_browser', { chatId: 'cht_1', action: 'screenshot' }).ok, false);
  assert.equal(validateToolCall('omp_browser', { chatId: 'cht_1', action: 'close', requestKey: 'key' }).ok, false);
  assert.equal(validateToolCall('omp_browser', { chatId: 'cht_1', action: 'click', index: 0, requestKey: 'key' }).ok, false);
  const omittedClick = validateToolCall('omp_browser', { chatId: 'cht_1', action: 'click', selector: '#submit', requestKey: 'key' });
  const explicitClick = validateToolCall('omp_browser', { chatId: 'cht_1', action: 'click', source: 'manual', selector: '#submit', requestKey: 'key' });
  assert.equal(omittedClick.ok, true);
  assert.equal(explicitClick.ok, true);
  assert.equal(omittedClick.fingerprint, explicitClick.fingerprint);
  assert.equal(validateToolCall('omp_browser', { chatId: 'cht_1', action: 'screenshot', source: 'guest' }).ok, true);
  assert.equal(validateToolCall('omp_browser', { chatId: 'cht_1', action: 'close', source: 'guest', requestKey: 'key' }).ok, true);

  assert.equal(validateToolCall('omp_unknown', {}).ok, false);
  assert.equal(validateToolCall('omp_projects', { extra: 1 }).ok, false);
  assert.equal(validateToolCall('omp_send', { chatId: 'cht_1', text: 'hi' }).ok, false); // missing requestKey
  assert.equal(validateToolCall('omp_send', { chatId: 'cht_1', text: 'x'.repeat(10001), requestKey: 'rk1' }).ok, false);
  assert.equal(validateToolCall('omp_send', { chatId: 'cht_1', text: '   ', requestKey: 'rk1' }).ok, false);
  const okSend = validateToolCall('omp_send', { chatId: 'cht_1', text: 'hello', requestKey: 'rk1' });
  assert.equal(okSend.ok, true);
  assert.equal(okSend.mutating, true);
  assert.equal(okSend.requestKey, 'rk1');

  // Oversized text gets bounded <= 64 KiB with limited: true
  const big = projectMcpResult({ status: 'completed', reply: 'A'.repeat(120 * 1024) });
  assert.equal(big.isError, undefined);
  assert.ok(Buffer.byteLength(big.content[0].text, 'utf8') <= MAX_MCP_TEXT_BYTES);
  assert.equal(JSON.parse(big.content[0].text).limited, true);

  // Image content attached separately, not duplicated in text JSON
  const withImg = projectMcpResult({ status: 'ready', url: 'http://127.0.0.1/', image: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } });
  assert.equal(withImg.content.length, 2);
  assert.equal(withImg.content[1].type, 'image');
  assert.equal(JSON.parse(withImg.content[0].text).image, undefined);
});

test('MCP transport routes omp_* before optional plugin, enforces Origin/id/auth/token rotation, and honors grant/remember/revoke/suspend/idempotency', async t => {
  const dir = makeTempDir(t);
  let allowConfirm = false;
  let confirmCalls = 0;
  let lastDialog = null;
  let dispatchCalls = 0;
  let endGrantCalls = 0;

  const fakeWorkspaces = {
    currentScope: () => ({ scopeKey: SCOPE_A, profileLabel: 'qa', project: dir }),
    beginGrant: () => {},
    endGrant: () => { endGrantCalls += 1; },
    listUiRows: () => [],
    dispatch: async ({ name, params }) => {
      dispatchCalls += 1;
      if (name === 'omp_projects') return { status: 'ready', projects: [{ projectId: 'prj_1', label: 'demo', chatCount: 0 }] };
      if (name === 'omp_create') return { status: 'ready', chatId: `cht_${dispatchCalls}`, projectId: params.projectId, title: 'New chat', connected: true };
      return { status: 'ready' };
    },
    shutdown: async () => {},
  };

  const assistantHost = createAssistantHost({
    providers: [{ id: 'dot', label: 'Dot' }],
    workspaces: fakeWorkspaces,
    userDataDir: dir,
    confirm: async opts => {
      confirmCalls += 1;
      lastDialog = opts;
      return allowConfirm;
    },
  });
  t.after(() => assistantHost.shutdown());

  // Optional Computer Use plugin FAILS to load: omp_* tools must still be listed and callable!
  const computerHost = createCodexDotComputerHost({
    userDataDir: dir,
    platform: 'linux',
    loadPlugin: async () => { throw new Error('Computer Use plugin missing'); },
    assistantTools: {
      instructions: assistantHost.instructions,
      hasTool: name => name.startsWith('omp_'),
      listTools: (pid, meta) => assistantHost.listTools(pid, meta),
      call: (pid, name, args, sig) => assistantHost.call(pid, name, args, sig),
    },
  });
  t.after(() => computerHost.shutdown());

  const conn1 = await computerHost.codexConnection();
  const url = conn1.args.find(a => a.includes('url=')).match(/"(http:\/\/127\.0\.0\.1:\d+\/mcp)"/)[1];
  const token1 = conn1.env.OMP_DESKTOP_DOT_COMPUTER_TOKEN;

  // Reject cross-origin requests (Origin header forbidden on loopback MCP)
  const originRes = await mcpPost(url, token1, { jsonrpc: '2.0', id: 1, method: 'ping' }, '', { Origin: 'https://evil.example' });
  assert.equal(originRes.status, 403);

  // Initialize MCP session
  const init = await mcpPost(url, token1, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.status, 200);
  const sid1 = init.headers.get('mcp-session-id');
  assert.ok(sid1);
  assert.match(init.json.result.instructions, /omp_\*/);
  assert.match(init.json.result.instructions, /Never fall back to Computer Use/);

  // tools/list advertises stable omp_* tools even before OMP grant and with broken plugin!
  const list = await mcpPost(url, token1, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid1);
  assert.equal(list.status, 200);
  assert.equal(list.json.result.tools.length, TOOL_DEFINITIONS.length);
  assert.equal(assistantHost.snapshot(SCOPE_A).discovered.discovered, true);

  // Reject missing/invalid request id on tools/call
  const badId = await mcpPost(url, token1, { jsonrpc: '2.0', method: 'tools/call', params: { name: 'omp_projects', arguments: {} } }, sid1);
  assert.equal(badId.json.error.code, -32600);

  // Denied before OMP grant
  const callDenied = await mcpPost(url, token1, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'omp_projects', arguments: {} },
  }, sid1);
  assert.equal(callDenied.json.result.isError, true);
  assert.equal(dispatchCalls, 0);

  // Connect Dot provider & cancel grant
  assistantHost.setScope({ scopeKey: SCOPE_A, profileLabel: 'qa', project: dir });
  assistantHost.setProviderState('dot', { enabled: true, connected: true, binding: BINDING_A, dotName: 'DotTest' });
  const canceled = await assistantHost.grant({ mode: 'session' });
  assert.equal(canceled.status, 'canceled');
  assert.equal(confirmCalls, 1);
  assert.match(lastDialog.detail, /unsandboxed/);
  assert.match(lastDialog.detail, /Connect PC already allows/);
  assert.match(lastDialog.detail, /Revoking OMP access/);
  assert.equal(assistantHost.isGranted('dot'), false);

  // Approve Remember grant
  allowConfirm = true;
  const granted = await assistantHost.grant({ mode: 'remember' });
  assert.equal(granted.status, 'ready');
  assert.equal(assistantHost.isGranted('dot'), true);

  // Now omp_projects succeeds
  const callOk = await mcpPost(url, token1, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'omp_projects', arguments: {} },
  }, sid1);
  assert.equal(callOk.json.result.isError, undefined);
  assert.equal(JSON.parse(callOk.json.result.content[0].text).projects[0].projectId, 'prj_1');

  // Idempotency: same requestKey + same args returns cached receipt; conflicting args fails!
  const create1 = await mcpPost(url, token1, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'omp_create', arguments: { projectId: 'prj_1', requestKey: 'key-create-1' } },
  }, sid1);
  const createReplay = await mcpPost(url, token1, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'omp_create', arguments: { projectId: 'prj_1', requestKey: 'key-create-1' } },
  }, sid1);
  assert.equal(create1.json.result.content[0].text, createReplay.json.result.content[0].text);
  const createConflict = await mcpPost(url, token1, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'omp_create', arguments: { projectId: 'prj_2', requestKey: 'key-create-1' } },
  }, sid1);
  assert.equal(createConflict.json.result.isError, true);
  assert.equal(JSON.parse(createConflict.json.result.content[0].text).status, 'conflict');

  // Suspend pauses access; resume with same binding+scope restores remembered grant
  await assistantHost.powerEvent('suspend');
  assert.equal(assistantHost.isGranted('dot'), false);
  await assistantHost.powerEvent('resume');
  assert.equal(assistantHost.isGranted('dot'), false);
  assistantHost.setProviderState('dot', { connected: true, binding: BINDING_A });
  assert.equal(assistantHost.isGranted('dot'), true);

  // Profile switch makes remembered grant dormant; returning to SCOPE_A restores it
  assistantHost.setScope({ scopeKey: SCOPE_B, profileLabel: 'other', project: dir });
  assert.equal(assistantHost.isGranted('dot'), false);
  assert.equal(assistantHost.snapshot(SCOPE_B).access.state, 'dormant');
  assistantHost.setScope({ scopeKey: SCOPE_A, profileLabel: 'qa', project: dir });
  assert.equal(assistantHost.isGranted('dot'), true);

  // Switching accounts through a disconnected state also forgets the previous grant.
  assistantHost.setProviderState('dot', { connected: false, binding: '' });
  assert.equal(assistantHost.snapshot(SCOPE_A).access.state, 'dormant');
  assistantHost.setProviderState('dot', { enabled: true, connected: true, binding: BINDING_B, dotName: 'OtherDot' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(assistantHost.isGranted('dot'), false);
  assert.deepEqual(await getAssistantPrefs(dir), { remember: null });
  assert.ok(endGrantCalls >= 1);

  // Executor replacement rotates bearer token and invalidates old MCP sessions!
  const conn2 = await computerHost.codexConnection();
  const token2 = conn2.env.OMP_DESKTOP_DOT_COMPUTER_TOKEN;
  assert.notEqual(token2, token1);
  const oldTokenRes = await mcpPost(url, token1, { jsonrpc: '2.0', id: 8, method: 'ping' }, sid1);
  assert.equal(oldTokenRes.status, 401);
  const oldSessionRes = await mcpPost(url, token2, {
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'omp_projects', arguments: {} },
  }, sid1);
  assert.equal(oldSessionRes.status, 400);
});

test('concurrent Dot preferences preserve the user toggle and authoritative binding label', async t => {
  const dir = makeTempDir(t);
  await Promise.all([
    updateCodexDotPrefs(dir, { dotName: 'Fixture Dot' }),
    updateCodexDotPrefs(dir, { enabled: true }),
    updateCodexDotPrefs(dir, { computerAccess: { target: 'private' } }),
  ]);
  const saved = await getCodexDotPrefs(dir);
  assert.equal(saved.dotName, 'Fixture Dot');
  assert.equal(saved.enabled, true);
  assert.equal(saved.computerAccess.target, 'private');
});

test('Remember restores across host restart only for the verified tuple, never for a session grant', async t => {
  const dir = makeTempDir(t);
  const configure = (binding = BINDING_A, scopeKey = SCOPE_A, userDataDir = dir) => {
    let grantStarted = 0;
    const host = createAssistantHost({
      userDataDir,
      confirm: async () => true,
      workspaces: { beginGrant: () => { grantStarted += 1; } },
    });
    host.setScope({ scopeKey, project: dir });
    const connect = () => host.setProviderState('dot', { enabled: true, connected: true, binding });
    return { host, connect, grantStarted: () => grantStarted };
  };

  let instance = configure();
  instance.connect();
  assert.equal((await instance.host.grant({ mode: 'session' })).status, 'ready');
  await instance.host.shutdown();
  instance = configure();
  instance.connect();
  await instance.host.syncCustomWorkspaceCandidates([]);
  assert.equal(instance.grantStarted(), 0);
  assert.equal((await instance.host.grant({ mode: 'remember' })).status, 'ready');
  await instance.host.shutdown();

  for (const [binding, scopeKey] of [[BINDING_B, SCOPE_A], [BINDING_A, SCOPE_B], [BINDING_A, SCOPE_A]]) {
    const restarted = configure(binding, scopeKey);
    await restarted.host.syncCustomWorkspaceCandidates([]);
    assert.equal(restarted.host.isGranted(), false);
    restarted.connect();
    assert.equal(restarted.host.isGranted(), binding === BINDING_A && scopeKey === SCOPE_A);
    await restarted.host.shutdown();
  }
  const notDirectory = path.join(dir, 'file-instead-of-directory');
  await fsp.writeFile(notDirectory, '');
  instance = configure(BINDING_A, SCOPE_A, notDirectory);
  instance.connect();
  assert.equal((await instance.host.grant({ mode: 'remember' })).status, 'error');
  assert.equal(instance.grantStarted(), 0);
  await instance.host.shutdown();
});

test('a revoked in-flight mutation cannot leak its result or run again', async t => {
  const dir = makeTempDir(t);
  const { promise, resolve } = Promise.withResolvers();
  const { promise: started, resolve: start } = Promise.withResolvers();
  let executions = 0;
  const host = createAssistantHost({
    userDataDir: dir,
    confirm: async () => true,
    workspaces: {
      async dispatch() {
        executions += 1;
        start();
        await promise;
        return { status: 'ready', chatId: 'do-not-leak' };
      },
    },
  });
  t.after(() => host.shutdown());
  host.setScope({ scopeKey: SCOPE_A, project: dir });
  host.setProviderState('dot', { enabled: true, connected: true, binding: BINDING_A });
  assert.equal((await host.grant()).status, 'ready');
  const arguments_ = { projectId: 'prj_1', requestKey: 'same-key' };
  const original = host.call('dot', 'omp_create', arguments_);
  const replay = host.call('dot', 'omp_create', arguments_);
  await started;
  await host.revoke();
  resolve();
  for (const result of await Promise.all([original, replay, host.call('dot', 'omp_create', arguments_)])) {
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.content[0].text, /do-not-leak/);
  }
  assert.equal(executions, 1);
});

test('dot-host synchronously invalidates assistantHost on disconnect and guards async getBindingKey with an epoch', async t => {
  const dir = makeTempDir(t);
  const states = [];
  const fakeAssistantHost = {
    instructions: 'test',
    setProviderState: (pid, st) => states.push({ pid, ...st }),
    revoke: async () => {},
    listTools: () => [],
    call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
  };

  let resolveBinding;
  const fakeRemote = {
    inspect: async () => ({ auth: { available: true }, cli: { available: true, execServerSupported: true }, executor: { state: 'connected', running: true, ready: true, dotAttached: true, dotName: 'DotA', adminBlocked: false } }),
    getBindingKey: () => new Promise(resolve => { resolveBinding = resolve; }),
    dispose: () => {},
  };

  const dotHost = createCodexDotHost({
    window: { isDestroyed: () => false, getContentBounds: () => ({ width: 800, height: 600 }) },
    userDataDir: dir,
    remoteHost: fakeRemote,
    computerHost: { status: () => ({ state: 'off' }), setRemoteState: async () => {}, shutdown: async () => {}, dispose: () => {}, disable: async () => {} },
    assistantHost: fakeAssistantHost,
  });
  t.after(() => dotHost.dispose());

  await dotHost.setEnabled(true);
  const p = dotHost.remoteStatus({ includeDot: true });
  // While getBindingKey is still pending, disable Dot -> must synchronously invalidate and discard stale binding!
  await dotHost.setEnabled(false);
  resolveBinding?.(BINDING_A);
  await p;
  assert.equal(states.some(s => s.connected === true && s.binding === BINDING_A), false);
});

test('assistant PTY shell strips env hazards and split ANSI escapes, isolates from human shells, and enforces stale IDs', { skip: process.platform !== 'linux' }, async t => {
  const dir = makeTempDir(t);
  // Stateful ANSI stripper handles sequences split across chunks
  const strip = createAnsiStripper();
  assert.equal(strip('hel\x1b') + strip('[31mlo\x1b]0;title') + strip('\x07 world\r\n'), 'hello world\n');

  // Assistant shell env excludes DISPLAY / DBUS / SSH_AUTH_SOCK
  const prevDisplay = process.env.DISPLAY;
  const prevSsh = process.env.SSH_AUTH_SOCK;
  process.env.DISPLAY = ':99';
  process.env.SSH_AUTH_SOCK = '/tmp/fake-ssh.sock';
  t.after(() => {
    if (prevDisplay === undefined) delete process.env.DISPLAY; else process.env.DISPLAY = prevDisplay;
    if (prevSsh === undefined) delete process.env.SSH_AUTH_SOCK; else process.env.SSH_AUTH_SOCK = prevSsh;
  });
  const launched = await shellLaunch(dir, { assistant: true });
  assert.equal(launched.env.DISPLAY, undefined);
  assert.equal(launched.env.SSH_AUTH_SOCK, undefined);
  assert.equal(launched.env.DBUS_SESSION_BUS_ADDRESS, undefined);

  const shellHost = createWorkspaceShellHost({ window: null, drain: () => {} });
  t.after(() => shellHost.shutdown());

  const wsKey = `saved:test:${dir}`;
  const opened = await shellHost.openAssistantShell(wsKey, dir, async () => wsKey);
  if (opened.status === 'unavailable' && /pidfd/i.test(opened.message || '')) return;
  assert.equal(opened.status, 'ready');
  assert.ok(opened.terminalId);

  const wr = shellHost.writeAssistantShell(wsKey, opened.terminalId, 'pwd -P; printf "ASSISTANT_%s_42\\n" MARKER\n');
  assert.equal(wr.status, 'accepted');

  let collected = '';
  let cursor = 0;
  for (let i = 0; i < 40 && !collected.includes('ASSISTANT_MARKER_42'); i++) {
    await new Promise(r => setTimeout(r, 100));
    const rd = shellHost.readAssistantShell(wsKey, opened.terminalId, cursor);
    assert.equal(rd.status, 'ready');
    collected += rd.output;
    cursor = rd.cursor;
  }
  assert.match(collected, /ASSISTANT_MARKER_42/);
  assert.ok(collected.includes(fs.realpathSync(dir)));

  // Stale terminalId refused
  assert.equal(shellHost.writeAssistantShell(wsKey, 'wrong-id', 'echo no\n').status, 'stale');

  // Interrupt + clean close
  assert.equal(shellHost.interruptAssistantShell(wsKey, opened.terminalId).status, 'accepted');
  const closed = await shellHost.closeAssistantShell(wsKey, opened.terminalId);
  assert.equal(closed.status, 'closed');
  assert.equal(shellHost.readAssistantShell(wsKey, opened.terminalId, 0).status, 'stale');
});

test('workspace helpers: .git refusal, project label disambiguation, public history projection, reported changes, ask validation, URL redaction, and chatWindows background retention', async () => {
  assert.equal(hasDotGitComponent('.git/config'), true);
  assert.equal(hasDotGitComponent('sub/.git/HEAD'), true);
  assert.equal(hasDotGitComponent('src/github.js'), false);

  const labels = disambiguateProjectLabels(['/tmp/north/work/app', '/tmp/south/work/app', '/tmp/other']);
  assert.notEqual(labels.get('/tmp/north/work/app'), labels.get('/tmp/south/work/app'));
  assert.equal(labels.get('/tmp/other'), 'other');

  const hist = projectHistoryMessages([
    { role: 'user', text: 'hello', images: [{ data: 'abc' }] },
    { role: 'tool', text: 'secret tool frame' },
    { role: 'assistant', text: 'world', archived: true },
    { role: 'assistant', text: 'final reply' },
  ]);
  assert.deepEqual(hist, [
    { role: 'user', text: 'hello', attachmentCount: 1 },
    { role: 'assistant', text: 'final reply' },
  ]);

  assert.deepEqual(eligibleReportedChanges({ name: 'edit', state: 'completed', editChanges: { kind: 'applied', files: [{ path: 'a.txt', diff: '+1' }] } }),
    [{ path: 'a.txt', diff: '+1', type: 'Edit', limited: false }]);
  assert.deepEqual(eligibleReportedChanges({ name: 'edit', state: 'denied', editChanges: { kind: 'proposed', files: [{ path: 'a.txt', diff: '+1' }] } }), []);
  assert.deepEqual(eligibleReportedChanges({ name: 'write', state: 'completed', primaryTarget: 'b.txt' }), [{ path: 'b.txt', type: 'Write' }]);

  const questions = [{ id: 'q1', question: 'Pick one', options: [{ label: 'Tea' }, { label: 'Coffee' }], multi: false }];
  assert.equal(validateAskAnswers(questions, [{ id: 'q1', selectedOptions: ['Invalid'] }]), null);
  assert.deepEqual(validateAskAnswers(questions, [{ id: 'q1', selectedOptions: ['Coffee'] }]), [{ id: 'q1', selectedOptions: ['Coffee'] }]);

  assert.equal(isCredentialedUrl('https://user:pass@example.com/a'), true);
  assert.equal(isCredentialedUrl('https://example.com/a?token=123#frag'), false);
  assert.equal(redactSnapshotUrl('https://example.com/path?secret=1#hash'), 'https://example.com/path');

  // chatWindows retainBackground / releaseBackground: never steals active, excluded from back(), enforces 8-view cap
  const fakeHost = {
    isDestroyed: () => false,
    show: () => {},
    focus: () => {},
    contentView: {
      children: [],
      getBounds: () => ({ width: 1000, height: 700 }),
      addChildView(v) { this.children.push(v); },
      removeChildView(v) { this.children = this.children.filter(c => c !== v); },
    },
  };
  const makeFakeView = () => {
    const listeners = new Map();
    return {
      visible: false,
      closed: false,
      setVisible(v) { this.visible = v; },
      setBounds() {},
      webContents: {
        isDestroyed() { return this._destroyed === true; },
        close() { this._destroyed = true; (listeners.get('destroyed') || []).forEach(fn => fn()); },
        focus() {},
        send() {},
        on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
        once(ev, fn) { this.on(ev, fn); },
        removeListener() {},
      },
      emitLoad() { (listeners.get('did-finish-load') || []).forEach(fn => fn()); },
    };
  };

  const cw = createChatWindows(3);
  const human = makeFakeView();
  cw.register(human, () => false, () => {}, fakeHost);
  human.emitLoad();

  // Wait a tick for initial activation
  await new Promise(r => setImmediate(r));
  const bg1 = cw.retainBackground({ id: 'bg1' }, () => {
    const v = makeFakeView();
    cw.register(v, t => t.id === 'bg1', () => {}, fakeHost);
    v.emitLoad();
    return v;
  });
  assert.equal(bg1.status, 'created');
  assert.equal(cw.isNeverPresented(bg1.view), true);
  assert.equal(bg1.view.visible, false);

  const bg2 = cw.retainBackground({ id: 'bg2' }, () => {
    const v = makeFakeView();
    cw.register(v, t => t.id === 'bg2', () => {}, fakeHost);
    v.emitLoad();
    return v;
  });
  assert.equal(bg2.status, 'created');

  // At cap (3 views), 4th fails with 'limit' without evicting human view
  const bg3 = cw.retainBackground({ id: 'bg3' }, () => makeFakeView());
  assert.equal(bg3.status, 'limit');

  // releaseBackground disposes idle never-presented view cleanly
  assert.equal(cw.releaseBackground(bg1.view).status, 'released');
  assert.equal(cw.size, 2);
});

test('host freezes fixed endReason on grant invalidation/replacement, scopes snapshot, and reports discovered.connected', async t => {
  const dir = await makeTempDir(t);
  const scopeA = { scopeKey: 'scope:a', executable: '/usr/bin/omp', version: '1.0.0', profile: { mode: 'inherited' }, profileLabel: 'Default', project: dir };
  const scopeB = { scopeKey: 'scope:b', executable: '/usr/bin/omp', version: '1.0.0', profile: { mode: 'named', name: 'Work' }, profileLabel: 'Work', project: dir };

  let releaseCreate = null;
  const workspaces = {
    currentScope: () => scopeA,
    beginGrant() {},
    endGrant() {},
    listUiRows: key => key === 'scope:a' ? [{ id: 'row_1', revision: 1, project: 'demo', chat: 'Test', state: 'idle' }] : [],
    dispatch: async ({ name }) => {
      if (name === 'omp_create') {
        releaseCreate = Promise.withResolvers();
        await releaseCreate.promise;
        return { status: 'ready', chatId: 'chat_secret_1', projectId: 'proj_1', title: 'New chat', connected: true, saved: false };
      }
      return { status: 'ready', chats: [] };
    },
  };

  const host = createAssistantHost({
    workspaces,
    userDataDir: dir,
    confirm: async () => true,
  });
  t.after(() => host.shutdown());

  host.setScope(scopeA);
  host.setProviderState('dot', { enabled: true, connected: true, binding: 'bind-1', dotName: 'Dot' });
  const granted = await host.grant({ providerId: 'dot', mode: 'remember' });
  assert.equal(granted.status, 'ready');
  assert.equal(host.snapshot('scope:a').discovered.connected, true);
  assert.equal(host.snapshot('scope:a').access.lastEndReason, '');

  // Explicit empty or mismatched scope yields no active grant controls, rows, or old reason
  const emptySnap = host.snapshot('');
  assert.equal(emptySnap.scopeReady, false);
  assert.equal(emptySnap.access.active, false);
  assert.equal(emptySnap.access.canGrant, false);
  assert.equal(emptySnap.access.canRevoke, false);
  assert.equal(emptySnap.access.lastEndReason, '');
  assert.deepEqual(emptySnap.rows, []);

  const wrongSnap = host.snapshot('scope:other');
  assert.equal(wrongSnap.scopeReady, false);
  assert.equal(wrongSnap.access.canGrant, false);
  assert.deepEqual(wrongSnap.rows, []);

  // Delay a create dispatch, disconnect Dot, then automatically restore same-binding remembered grant before create settles
  const pendingCall = host.call('dot', 'omp_create', { projectId: 'proj_1', requestKey: 'req-disconnect-1' });
  await new Promise(r => setImmediate(r));
  host.setProviderState('dot', { enabled: true, connected: false, binding: '' });
  // Remembered restore on same binding
  host.setProviderState('dot', { enabled: true, connected: true, binding: 'bind-1', dotName: 'Dot' });
  releaseCreate.resolve();
  const denied = await pendingCall;
  assert.equal(denied.isError, true);
  const parsed = JSON.parse(denied.content[0].text);
  assert.equal(parsed.status, 'denied');
  assert.match(parsed.error, /Dot disconnected; remembered OMP access is dormant/i);
  assert.equal(parsed.chatId, undefined, 'must not expose old result after authorization loss');

  // Automatic restore retains lastEndReason for scopeA, not scopeB
  assert.match(host.snapshot('scope:a').access.lastEndReason, /Dot disconnected/i);
  host.setScope(scopeB);
  assert.equal(host.snapshot('scope:b').access.lastEndReason, '');

  // Switching back to scopeA and user-approving grant clears lastEndReason
  host.setScope(scopeA);
  const updated = await host.grant({ providerId: 'dot', mode: 'session' });
  assert.equal(updated.status, 'ready');
  assert.equal(host.snapshot('scope:a').access.lastEndReason, '');
});

test('omp_create enforces 25s startup budget per phase, cleans up fresh views, and returns timeout with no late effects', { timeout: 10_000 }, async t => {
  // Production deadlines are intentionally unref'ed. This fixture has no
  // Electron loop or active child, so hold a bounded referenced handle while
  // exercising real timeout paths (Node 22 otherwise cancels pending tests).
  const fixtureKeepAlive = setTimeout(() => {}, 10_000);
  t.after(() => clearTimeout(fixtureKeepAlive));
  const dir = await makeTempDir(t);
  const projectDir = path.join(dir, 'proj');
  await fs.promises.mkdir(projectDir, { recursive: true });
  const { scopeKey } = require('../workspace/profile-reveal.cjs');
  const fakeCatalogScope = { profile: { mode: 'default' }, root: dir, agentConfig: { root: dir } };
  const computedScopeKey = scopeKey('/usr/bin/omp', fakeCatalogScope);
  const scope = { scopeKey: computedScopeKey, executable: '/usr/bin/omp', version: '1.0.0', profile: { mode: 'inherited' }, profileLabel: 'Default', project: projectDir };

  let releasedViews = 0;
  let retainedCount = 0;
  let readyDeferred = null;
  let prepareDeferred = null;
  let mode = 'hang-load';

  const fakeView = { id: 'bg-view' };
  const chatWindows = {
    retainBackground() {
      retainedCount += 1;
      readyDeferred = Promise.withResolvers();
      if (mode === 'hang-prepare') {
        readyDeferred.resolve(true);
      }
      return { status: 'created', view: fakeView, ready: readyDeferred.promise };
    },
    releaseBackground() {
      releasedViews += 1;
      return { status: 'released' };
    },
  };

  const ws = createAssistantWorkspaces({
    chatWindows,
    createWorkspace: () => fakeView,
    prepareTimeoutMs: 60,
    catalogFactory: () => ({
      list: async () => ({ status: 'ready' }),
      currentScope: () => ({ scope: fakeCatalogScope, records: [], byPath: new Map() }),
      clear() {},
    }),
  });
  t.after(() => ws.shutdown());

  let prepareSignalAborted = false;
  ws.registerView(fakeView, {
    getScope: () => scope,
    getWriter: () => null,
    getGeneration: () => 1,
    getTarget: () => ({ cwd: projectDir }),
    prepareAssistant: (_action, _timeout, _current, signal) => {
      prepareDeferred = Promise.withResolvers();
      signal?.addEventListener('abort', () => { prepareSignalAborted = true; }, { once: true });
      return prepareDeferred.promise;
    },
  });

  const host = createAssistantHost({
    workspaces: ws,
    userDataDir: dir,
    confirm: async () => true,
  });
  t.after(() => host.shutdown());
  host.setScope(scope);
  host.setProviderState('dot', { enabled: true, connected: true, binding: 'bind-t', dotName: 'Dot' });
  await host.grant({ providerId: 'dot', mode: 'session', customWorkspaces: [projectDir] });

  const projRes = JSON.parse((await host.call('dot', 'omp_projects', {})).content[0].text);
  const projectId = projRes.projects[0].projectId;

  // 1. Unready retained view -> Workspace load timed out.
  mode = 'hang-load';
  const loadTimeout = JSON.parse((await host.call('dot', 'omp_create', { projectId, requestKey: 'req-load-timeout' })).content[0].text);
  assert.equal(loadTimeout.status, 'timeout');
  assert.equal(loadTimeout.error, 'Workspace load timed out.');
  assert.equal(releasedViews, 1);
  assert.deepEqual(ws.listUiRows(scope.scopeKey), []);

  // Same-key replay returns the cached timeout receipt without creating another view
  const countBeforeReplay = retainedCount;
  const replay = JSON.parse((await host.call('dot', 'omp_create', { projectId, requestKey: 'req-load-timeout' })).content[0].text);
  assert.equal(replay.status, 'timeout');
  assert.equal(retainedCount, countBeforeReplay);

  // Resolving stale load promise after timeout causes no late row
  readyDeferred.resolve(true);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(ws.listUiRows(scope.scopeKey), []);

  // 2. Blocked writer preparation -> OMP writer startup timed out. + aborts signal
  mode = 'hang-prepare';
  const prepTimeout = JSON.parse((await host.call('dot', 'omp_create', { projectId, requestKey: 'req-prep-timeout' })).content[0].text);
  assert.equal(prepTimeout.status, 'timeout');
  assert.equal(prepTimeout.error, 'OMP writer startup timed out.');
  assert.equal(prepareSignalAborted, true);
  assert.equal(releasedViews, 2);
  assert.deepEqual(ws.listUiRows(scope.scopeKey), []);

  // Resolving stale prepare promise after timeout causes no late row
  prepareDeferred.resolve({ status: 'ready' });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(ws.listUiRows(scope.scopeKey), []);
});

test('Workspace index groups by verified directory, not label, and exposes no MCP authority', async t => {
  const root = makeTempDir(t);
  const { scopeKey } = require('../workspace/profile-reveal.cjs');
  const catalogScope = { profile: { mode: 'default' }, root, agentConfig: { root } };
  const activeKey = scopeKey('/usr/bin/omp', catalogScope);
  const north = path.join(root, 'north', 'app');
  const south = path.join(root, 'south', 'app');
  const missing = path.join(root, 'missing', 'app');
  await Promise.all([north, south].map(dir => fsp.mkdir(dir, { recursive: true })));
  const ws = createAssistantWorkspaces({
    chatWindows: {}, idleReleaseMs: 0,
    catalogFactory: () => ({
      list: async () => ({ status: 'ready' }),
      currentScope: () => ({ scope: catalogScope, records: [], byPath: new Map() }),
      clear() {},
    }),
  });
  t.after(() => ws.shutdown());
  const scope = { executable: '/usr/bin/omp', profile: catalogScope.profile, scopeKey: activeKey, project: north };
  let liveScope = scope;
  for (const [i, cwd] of [north, north, south, missing].entries()) {
    const writer = { surface: 'interactive', activeMode: 'tools' };
    const target = { cwd, id: `fixture-${i}` };
    ws.registerView({}, {
      getScope: () => liveScope, getWriter: () => writer, getTarget: () => target,
      getGeneration: () => 1, prepareAssistant: async () => ({ status: 'ready' }),
    });
  }
  let epoch = 1;
  const begin = () => ws.beginGrant({ epoch, providerId: 'dot', scope, scopeKey: activeKey });
  const call = (name, params = {}) => ws.dispatch({ epoch, name, params, isGrantCurrent: () => true });
  const open = async () => {
    const { chats } = await call('omp_chats');
    assert.equal(chats.length, 4);
    for (const { chatId } of chats) assert.equal((await call('omp_open', { chatId })).status, 'ready');
    return chats;
  };
  begin();
  const chats = await open();
  const rows = ws.listUiRows(activeKey);
  assert.deepEqual(rows.map(r => r.project), ['app (north)', 'app (north)', 'app (south)', 'app']);
  const keys = rows.map(r => r.workspaceKey);
  assert.match(keys[0], /^uiws_[0-9a-f]{24}$/);
  assert.match(keys[2], /^uiws_[0-9a-f]{24}$/);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.equal(keys[3], '', 'no shared identity on failed directory verification');
  assert.ok(!JSON.stringify(rows).includes(root), 'no absolute path in UI projection');
  assert.ok(!chats.some(chat => keys.includes(chat.projectId) || 'workspaceKey' in chat));
  assert.equal((await call('omp_chats', { projectId: keys[0] })).status, 'stale');
  assert.equal((await ws.revealUiRow({ id: keys[0], expectedScopeKey: activeKey })).status, 'stale');
  assert.deepEqual(ws.listUiRows(activeKey).map(r => r.workspaceKey), keys);
  assert.deepEqual(ws.listUiRows(activeKey).map(r => r.project), rows.map(r => r.project));
  assert.deepEqual(ws.listUiRows('different-profile'), []);
  liveScope = { ...scope, scopeKey: 'different-profile' };
  assert.deepEqual(ws.listUiRows(activeKey), [], 'drifting view scope must not leak dashboard rows');
  liveScope = scope;
  ws.endGrant();
  assert.deepEqual(ws.listUiRows(activeKey), []);
  epoch += 1;
  begin();
  await open();
  const renewed = ws.listUiRows(activeKey);
  assert.notEqual(renewed[0].workspaceKey, keys[0]);
  assert.equal(renewed[0].workspaceKey, renewed[1].workspaceKey);
});
