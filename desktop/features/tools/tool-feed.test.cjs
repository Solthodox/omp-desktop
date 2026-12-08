const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createToolFeed } = require('./tool-feed.cjs');
const { projectMessages } = require('../sessions/session-history.cjs');

const text = text => ({ type: 'text', text });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const assistant = (...content) => ({ role: 'assistant', content });
const start = (toolCallId, toolName, args) => ({ type: 'tool_execution_start', toolCallId, toolName, args });
const end = (toolCallId, toolName, output, isError = false) => ({ type: 'tool_execution_end', toolCallId, toolName,
  result: { content: [text(output)] }, isError });
const saved = event => ({ role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName,
  isError: event.isError, ...event.result });

test('parallel requests use call IDs, replace partial output, and never attach a result to the last-started card', () => {
  const feed = createToolFeed();
  const requests = assistant(call('one', 'read', { path: 'first.txt' }), call('two', 'read', { path: 'second.txt' }));
  const cards = new Map();
  function receive(event) {
    for (const card of feed.accept(event)) cards.set(card.toolCallId, card);
  }
  receive({ type: 'message_end', messageId: 'unrelated-message-id', message: requests });
  receive(start('one', 'read', { path: 'first.txt' }));
  receive(start('two', 'read', { path: 'second.txt' }));
  assert.equal(cards.get('one').state, 'requested');
  const update = { type: 'tool_execution_update', toolCallId: 'one', toolName: 'read' };
  receive({ ...update, partialResult: { content: [text('initial')] } });
  receive({ ...update, partialResult: { content: [text('revised')] } });
  assert.equal(cards.get('one').resultText, 'revised');
  assert.equal(cards.get('one').state, 'running');
  const first = end('one', 'read', 'ONE'), second = end('two', 'read', 'TWO');
  receive(second);
  receive(first);
  receive({ type: 'message_end', message: saved(second) });
  receive(update);
  const live = [...cards.values()];
  assert.deepEqual(live.map(({ toolCallId, state, resultText }) => [toolCallId, state, resultText]), [
    ['one', 'completed', 'ONE'], ['two', 'completed', 'TWO'],
  ]);
  assert.deepEqual(projectMessages([requests, saved(second), saved(first)]), live.map(card => ({ role: 'tool', ...card })));
});

test('streamed edit preview is not an execution result and unrecognized update data is private', () => {
  const feed = createToolFeed();
  const stream = { type: 'tool_stream_update', toolCallId: 'A', toolName: 'edit', update: {
    delta: 'PRIVATE', headers: { authorization: 'PRIVATE' }, files: [{ path: 'src/foo', diff: '-old\n+new', original: 'PRIVATE' }],
  } };
  const [card] = feed.accept(stream);
  assert.equal(card.state, 'requested');
  assert.equal(card.argumentsText, '');
  assert.deepEqual(card.changes, [{ path: 'src/foo', diff: '-old\n+new' }]);
  assert.equal(card.resultText, '');
  assert.doesNotMatch(JSON.stringify(card), /PRIVATE/);
  const [other] = feed.accept({ ...stream, toolCallId: 'B', toolName: 'custom', update: { text: 'PRIVATE', files: stream.update.files } });
  assert.doesNotMatch(JSON.stringify(other), /PRIVATE|src\/foo/);
});

test('applied edit metadata supersedes proposals and matches the saved projection', () => {
  const request = call('a', 'edit', { path: 'one/same.txt', input: 'an OMP patch' });
  const event = end('a', 'edit', 'updated two files');
  event.result.details = { path: '/ignored', diff: 'ignored', perFileResults: [
    { path: '/new/same.txt', sourcePath: '/old/same.txt', op: 'update', diff: '-1│before\n+1|after',
      oldText: 'PRIVATE_SNAPSHOT', newText: 'PRIVATE_SNAPSHOT', diagnostics: 'PRIVATE_DIAGNOSTICS' },
    { path: '/other/same.txt', op: 'create', diffOmitted: true },
    { path: '/failed.txt', isError: true, diff: 'PRIVATE_ERROR' },
  ] };
  const feed = createToolFeed();
  feed.request(request);
  const proposal = { type: 'tool_stream_update', toolCallId: 'a', toolName: 'edit',
    update: { files: [{ path: 'proposed.txt', diff: '+proposal' }] } };
  const [pending] = feed.accept(proposal);
  assert.equal(pending.target, 'one/same.txt');
  assert.match(pending.argumentsText, /an OMP patch/);
  assert.deepEqual(feed.accept(proposal), []);
  const [applied] = feed.accept(event);
  assert.deepEqual(applied.changes, [
    { path: '/new/same.txt', sourcePath: '/old/same.txt', operation: 'update', diff: '-1│before\n+1|after' },
    { path: '/other/same.txt', operation: 'create', omitted: true },
  ]);
  assert.deepEqual(projectMessages([assistant(request), saved(event)]), [{ role: 'tool', ...applied }]);
  assert.deepEqual(feed.accept(proposal), []);
  assert.doesNotMatch(JSON.stringify(applied), /PRIVATE_|ignored|proposal/);
  for (const [details, expected] of [
    [undefined, undefined], [{ diff: '-before\n+after' }, [{ diff: '-before\n+after' }]],
    [{ path: '/no-diff' }, [{ path: '/no-diff' }]], [{ diffOmitted: true }, [{ omitted: true }]],
  ]) {
    const next = createToolFeed();
    next.request(request);
    next.accept(proposal);
    assert.deepEqual(next.accept({ ...event, result: { ...event.result, details } })[0].changes, expected);
  }
  const denied = createToolFeed();
  denied.request(request);
  denied.accept(proposal);
  const failure = end('a', 'edit', 'Tool call denied by user: edit', true);
  failure.result.details = event.result.details;
  assert.equal(denied.accept(failure)[0].changes, undefined);
});

test('retains complete safe paths and diff lines within a per-call budget', () => {
  const feed = createToolFeed();
  const request = start('bounded', 'edit', { path: 'a'.repeat(200), input: 'patch' });
  assert.equal(feed.accept(request)[0].target, 'a'.repeat(159) + '…');
  const files = [{ path: '/a', diff: '+complete\n+' + 'x'.repeat(5000) + '\n+PRIVATE_SUFFIX' },
    ...Array.from({ length: 8 }, (_, i) => ({ path: `/file-${i}` }))];
  const [proposal] = feed.accept({ type: 'tool_stream_update', toolCallId: 'bounded', toolName: 'edit', update: { files } });
  assert.equal(proposal.changesOmitted, true);
  assert.equal(proposal.changes.length, 8);
  assert.deepEqual(proposal.changes[0], { path: '/a', diff: '+complete\n', omitted: true });
  assert.ok(proposal.changes.reduce((size, change) => size + change.path.length + (change.diff?.length ?? 0), 0) <= 4096);
  const [interrupted] = feed.interrupt();
  assert.equal(interrupted.changes, undefined);
  assert.doesNotMatch(JSON.stringify(proposal), /PRIVATE_SUFFIX/);
});

test('a sensitive structured path or diff clears every preview and latches withholding', () => {
  for (const secret of [
    { path: '/safe', sourcePath: '/home/user/.ssh/id_rsa' },
    { path: '/safe', diff: '+1|Authorization: Bearer PRIVATE' },
    { path: '/safe', diff: '-1│.env.local' },
  ]) {
    const feed = createToolFeed();
    const stream = { type: 'tool_stream_update', toolCallId: 'a', toolName: 'edit' };
    feed.accept(start('a', 'edit', { path: 'example.txt', input: 'patch' }));
    feed.accept({ ...stream, update: { files: [{ path: 'example.txt', diff: '+initial' }] } });
    const [privateCard] = feed.accept({ ...stream, update: { files: [secret] } });
    assert.match(privateCard.argumentsText, /withheld/i);
    assert.match(privateCard.resultText, /withheld/i);
    assert.equal(privateCard.target, undefined);
    assert.equal(privateCard.changes, undefined);
    assert.deepEqual(feed.accept({ ...stream, update: { files: [{ path: 'example.txt', diff: '+later' }] } }), []);
    const terminal = end('a', 'edit', 'PRIVATE_OUTPUT');
    terminal.result.details = { path: 'example.txt', diff: '+safe-looking' };
    const [finished] = feed.accept(terminal);
    assert.equal(finished.changes, undefined);
    assert.doesNotMatch(JSON.stringify(finished), /PRIVATE_|example|safe-looking/);
    const finalOnly = createToolFeed();
    finalOnly.accept(start('a', 'edit', { path: 'example.txt' }));
    const [redacted] = finalOnly.accept({ ...terminal, result: { ...terminal.result, details: secret } });
    assert.equal(redacted.changes, undefined);
    assert.doesNotMatch(JSON.stringify(redacted), /PRIVATE_|example/);
  }
});

test('sources come only from safe completed read metadata and displayable output', () => {
  function read(details, { output = 'safe output', isError } = {}) {
    const request = call('r', 'read', { path: 'safe.txt' });
    const event = end('r', 'read', output, isError);
    event.result.details = details;
    const feed = createToolFeed();
    feed.request(request);
    const [card] = feed.accept(event);
    assert.deepEqual(projectMessages([assistant(request), saved(event)]), [{ role: 'tool', ...card }]);
    return card;
  }
  assert.deepEqual(read({ displayReadTargetLinks: [null, '../relative', '/a/file.txt', '/a/file.txt',
    '/b/file.txt'], resolvedPath: '/ignored' }).sources, [
    { kind: 'file', target: '/a/file.txt' }, { kind: 'file', target: '/b/file.txt' },
  ]);
  assert.equal(read({ displayReadTargetLinks: Array.from({ length: 12 }, (_, i) => `/item-${i}`) }).sources.length, 8);
  assert.deepEqual(read({ meta: { source: { type: 'path', value: '/fallback' } } }).sources,
    [{ kind: 'file', target: '/fallback' }]);
  assert.deepEqual(read({ url: 'https://example.test/before', finalUrl: 'https://example.test/after' }).sources,
    [{ kind: 'web', target: 'https://example.test/after' }]);
  for (const details of [
    undefined, { resolvedPath: 'path guessed from text' }, { resolvedPath: '/dir', isDirectory: true },
    { resolvedPath: '/newline\npath' }, { resolvedPath: '/' + 'x'.repeat(512) }, { url: 'agent://private' },
    { url: 'https://username:PRIVATE@example.test/a' }, { url: 'https://example.test/?key=value' },
    { url: 'https://example.test/a#frag' }, { url: 'https://example.test/%2Eenv' },
    { url: 'javascript:alert(1)' }, { resolvedPath: '/home/example/.env' },
  ]) {
    const card = read(details);
    assert.equal(card.sources, undefined);
    assert.doesNotMatch(JSON.stringify(card), /PRIVATE_/);
  }
  assert.equal(read({ resolvedPath: '/ok' }, { output: '', isError: false }).sources, undefined);
  assert.equal(read({ resolvedPath: '/ok' }, { output: 'Tool call denied by user: read', isError: true }).sources, undefined);
  const write = createToolFeed();
  write.accept(start('w', 'write', { path: 'out' }));
  const event = end('w', 'write', 'written');
  event.result.details = { resolvedPath: '/reported/out', diff: 'PRIVATE_DIFF' };
  assert.deepEqual(write.accept(event)[0].changes, [{ path: '/reported/out', operation: 'write' }]);
});

test('exact OMP denials and interrupted dialogs are distinct from successful output and unrelated failures', () => {
  const denial = 'Tool call denied by user: write';
  const disconnected = 'RPC client disconnected before extension UI response completed';
  for (const [output, isError, state] of [
    [denial, true, 'denied'], ['Tool call denied by extension: write', true, 'denied'], [denial, false, 'completed'],
    [`An example: ${denial}`, true, 'failed'], [`${denial}\nOther failure`, true, 'failed'],
    ['Tool call denied by user: read', true, 'failed'], ['ENOENT: missing file', true, 'failed'],
    [disconnected, true, 'interrupted'], [disconnected, false, 'completed'], [`Other error: ${disconnected}`, true, 'failed'],
  ]) {
    const feed = createToolFeed();
    feed.accept(start('a', 'write', { path: 'target.txt', content: 'actual text' }));
    const [card] = feed.accept(end('a', 'write', output, isError));
    assert.equal(card.state, state);
    assert.equal(card.resultText, output);
  }
});

test('a generation seals interrupted calls; another child can reuse that ID', () => {
  const args = { path: 'target.txt' };
  const feed = createToolFeed();
  for (const id of ['a', 'b', 'c']) feed.accept(start(id, 'read', args));
  feed.accept(end('b', 'read', 'already done'));
  assert.deepEqual(feed.interrupt().map(card => [card.toolCallId, card.state]), [['a', 'interrupted'], ['c', 'interrupted']]);
  assert.deepEqual(feed.accept(end('a', 'read', 'late')), []);
  const next = createToolFeed();
  next.accept(start('a', 'read', args));
  assert.equal(next.accept(end('a', 'read', 'next writer'))[0].resultText, 'next writer');
  const [unfinished] = projectMessages([assistant(call('a', 'read', args))]);
  assert.equal(unfinished.state, 'interrupted');
  const failed = saved(end('a', 'read', 'Tool was not executed.', true));
  failed.details = { __synthetic: true, source: 'assistant_stop_aborted', upstreamError: 'PRIVATE' };
  const [aborted] = projectMessages([assistant(call('a', 'read', args)), failed]);
  assert.equal(aborted.state, 'interrupted');
  assert.doesNotMatch(JSON.stringify(aborted), /PRIVATE/);
});

test('only allowlisted, bounded display fields cross the IPC/history boundary', () => {
  const feed = createToolFeed();
  const [requested] = feed.accept({ type: 'message_end', message: assistant(
    { type: 'thinking', thinking: 'PRIVATE' }, { ...call('a', 'write',
      { path: 'output.txt', content: 'a'.repeat(10000) + 'UNSEEN', credentials: { token: 'PRIVATE' } }), thoughtSignature: 'PRIVATE' }) });
  assert.match(requested.argumentsText, /path: output\.txt/);
  assert.match(requested.argumentsText, /Preview truncated/);
  assert.ok(requested.argumentsText.length <= 4096);
  assert.doesNotMatch(JSON.stringify(requested), /PRIVATE|UNSEEN/);
  const [finished] = feed.accept({ type: 'tool_execution_end', toolCallId: 'a', toolName: 'write', result: {
    details: { rawBody: 'PRIVATE' }, providerMetadata: 'PRIVATE', content: [{ type: 'thinking', thinking: 'PRIVATE' },
      { ...text('b'.repeat(6000) + 'UNSEEN'), metadata: 'PRIVATE' }, { type: 'image', data: 'blob:PRIVATE', url: 'PRIVATE' }],
  } });
  assert.equal(finished.unavailableAttachments, 1);
  assert.match(finished.resultText, /Preview truncated/);
  assert.ok(finished.resultText.length <= 4096);
  assert.doesNotMatch(JSON.stringify(finished), /PRIVATE|UNSEEN/);
});

test('credential paths suppress previews throughout the call, including later updates without arguments', () => {
  for (const path of ['.env.local', '/home/user/.ssh/id_ed25519:1', 'service-identity.pem', 'config/credentials.json']) {
    for (const name of ['read', 'write']) {
      const feed = createToolFeed();
      const args = name === 'read' ? { path } : { path, content: 'PRIVATE' };
      const cards = [...feed.accept(start('c', name, args)), ...feed.accept({ type: 'tool_execution_update', toolCallId: 'c',
        toolName: name, partialResult: { content: [text('PRIVATE')] } }), ...feed.accept(end('c', name, 'PRIVATE'))];
      assert.equal(cards.at(-1).state, 'completed');
      assert.match(cards.at(-1).resultText, /withheld/i);
      assert.doesNotMatch(JSON.stringify(cards), /PRIVATE/);
      assert.doesNotMatch(JSON.stringify(projectMessages([assistant(call('c', name, args)), saved(end('c', name, 'PRIVATE'))])), /PRIVATE/);
    }
  }
  for (const output of ['-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE', 'Authorization: Bearer PRIVATE', '{"apiKey":"PRIVATE"}']) {
    const feed = createToolFeed();
    feed.accept(start('c', 'read', { path: 'settings.json' }));
    assert.doesNotMatch(JSON.stringify(feed.accept(end('c', 'read', output))), /PRIVATE/);
  }
});

test('later partials cannot disclose the value after an earlier credential header was withheld', () => {
  const feed = createToolFeed();
  feed.accept(start('log', 'bash', { command: 'inspect-log' }));
  const partial = content => feed.accept({ type: 'tool_execution_update', toolCallId: 'log', toolName: 'bash',
    partialResult: { content: [text(content)] } });
  assert.match(partial('Authorization:')[0].resultText, /withheld/i);
  assert.doesNotMatch(JSON.stringify(partial('PRIVATE')), /PRIVATE/);
  assert.match(feed.accept(end('log', 'bash', 'PRIVATE'))[0].resultText, /withheld/i);
});

test('tool-only history has no blank assistant bubble before or after the card', () => {
  const rows = projectMessages([assistant(text('  '), call('a', 'read', { path: 'marker.txt' }), text('\n')),
    saved(end('a', 'read', 'visible'))]);
  assert.deepEqual(rows.map(row => [row.role, row.resultText]), [['tool', 'visible']]);
});
