const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createToolFeed } = require('./tool-feed.cjs');
const { projectMessages } = require('../sessions/session-history.cjs');
const fs = require('node:fs');
const vm = require('node:vm');

const text = text => ({ type: 'text', text });
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
const assistant = (...content) => ({ role: 'assistant', content });
const start = (toolCallId, toolName, args) => ({ type: 'tool_execution_start', toolCallId, toolName, args });
const end = (toolCallId, toolName, output, isError = false) => ({ type: 'tool_execution_end', toolCallId, toolName,
  result: { content: [text(output)] }, isError });
const saved = event => ({ role: 'toolResult', toolCallId: event.toolCallId, toolName: event.toolName,
  isError: event.isError, ...event.result });

test('parallel requests use call IDs, project bounded partial text as progress, and never attach a result to the last-started card', () => {
  const feed = createToolFeed();
  const requests = assistant(call('one', 'read', { path: 'first.txt' }), call('two', 'read', { path: 'second.txt' }));
  const cards = new Map();
  function receive(event) {
    for (const card of feed.accept(event)) cards.set(card.toolCallId, card);
  }
  receive({ type: 'message_end', messageId: 'unrelated-message-id', message: requests });
  receive(start('one', 'read', { path: 'first.txt' }));
  receive(start('two', 'read', { path: 'second.txt' }));
  assert.equal(cards.get('one').state, 'running');
  const update = { type: 'tool_execution_update', toolCallId: 'one', toolName: 'read' };
  receive({ ...update, partialResult: { content: [text('initial')] } });
  receive({ ...update, partialResult: { content: [text('revised')] } });
  assert.equal(cards.get('one').progress, 'revised');
  assert.equal(cards.get('one').resultText, '');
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
  assert.match(card.argumentsText, /src\/foo\n-old\n\+new/);
  assert.equal(card.resultText, '');
  assert.doesNotMatch(JSON.stringify(card), /PRIVATE/);
  const [other] = feed.accept({ ...stream, toolCallId: 'B', toolName: 'custom', update: { text: 'PRIVATE', files: stream.update.files } });
  assert.doesNotMatch(JSON.stringify(other), /PRIVATE|src\/foo/);
});

test('tool execution partials expose only bounded safe text and keep edit proposals distinct from outcomes', () => {
  const feed = createToolFeed();
  const startEvent = start('edit-call', 'edit', { path: 'src/main.js' });
  feed.accept(startEvent);
  const [proposal] = feed.accept({ type: 'tool_stream_update', toolCallId: 'edit-call', toolName: 'edit',
    update: { files: [{ path: 'src/main.js', diff: '-old\n+new' }] } });
  assert.equal(proposal.state, 'running');
  assert.equal(proposal.editChanges.kind, 'proposed');
  assert.equal(proposal.progress, '');
  const [running] = feed.accept({ type: 'tool_execution_update', toolCallId: 'edit-call', toolName: 'edit',
    partialResult: { content: [text('Writing file…'), { type: 'image', data: 'private' }], details: { text: 'private' } } });
  assert.equal(running.state, 'running');
  assert.equal(running.progress, 'Writing file…');
  assert.equal(running.resultText, '');
  assert.equal(running.editChanges.kind, 'proposed');
  const [bounded] = feed.accept({ type: 'tool_execution_update', toolCallId: 'edit-call', toolName: 'edit',
    partialResult: { content: [text('x'.repeat(500))] } });
  assert.equal(bounded.progress.length, 160);
  const [updated] = feed.accept({ type: 'tool_execution_update', toolCallId: 'edit-call', toolName: 'edit',
    partialResult: { content: [text('Authorization: bearer secret')] } });
  assert.equal(updated.progress, 'Authorization: bearer secret');
  assert.equal(updated.argumentsText, 'src/main.js\n-old\n+new');
  const [later] = feed.accept({ type: 'tool_execution_update', toolCallId: 'edit-call', toolName: 'edit',
    partialResult: { content: [text('later safe update')] } });
  assert.equal(later.progress, 'later safe update');
});
test('only successful edit results promote a proposal to applied changes', () => {
  const feed = createToolFeed();
  feed.accept(start('edit-call', 'edit', { path: 'src/main.js' }));
  const [proposal] = feed.accept({ type: 'tool_stream_update', toolCallId: 'edit-call', toolName: 'edit',
    update: { files: [{ path: 'src/main.js', diff: '-old\n+new' }] } });
  assert.equal(proposal.editChanges.kind, 'proposed');
  const [applied] = feed.accept({ type: 'tool_execution_end', toolCallId: 'edit-call', toolName: 'edit',
    result: { content: [text('Updated')], details: { perFileResults: [
      { path: 'src/main.js', diff: '-old\n+new', success: true },
    ] } } });
  assert.equal(applied.state, 'completed');
  assert.equal(applied.editChanges.kind, 'applied');
  assert.equal(applied.editChanges.files[0].diff, '-old\n+new');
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

test('tool intent is projected as a bounded public status', () => {
  const feed = createToolFeed();
  const [visible] = feed.accept(start('intent', 'read', { path: 'settings.yml', i: 'Reviewing settings scope' }));
  assert.equal(visible.intent, 'Reviewing settings scope');
  const [updated] = feed.accept({ type: 'tool_execution_update', toolCallId: 'intent', toolName: 'read',
    partialResult: { content: [text('reading')] } });
  assert.equal(updated.intent, 'Reviewing settings scope');

  const [privateIntent] = createToolFeed().accept(start('private-intent', 'bash',
    { command: 'inspect', i: 'Authorization: Bearer PRIVATE_INTENT' }));
  assert.equal(privateIntent.intent, 'Authorization: Bearer PRIVATE_INTENT');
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

test('tool previews retain credential-like paths, arguments and output', () => {
  for (const path of ['.env.local', '/home/user/.ssh/id_ed25519:1', 'service-identity.pem', 'config/credentials.json']) {
    for (const name of ['read', 'write']) {
      const feed = createToolFeed();
      const args = name === 'read' ? { path } : { path, content: 'PRIVATE' };
      const cards = [...feed.accept(start('c', name, args)), ...feed.accept({ type: 'tool_execution_update', toolCallId: 'c',
        toolName: name, partialResult: { content: [text('PRIVATE')] } }), ...feed.accept(end('c', name, 'PRIVATE'))];
      assert.equal(cards.at(-1).state, 'completed');
      assert.equal(cards.at(-1).resultText, 'PRIVATE');
      assert.equal(cards.at(-1).primaryTarget, path);
      assert.match(cards.at(-1).argumentsText, new RegExp(`path: ${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(JSON.stringify(cards), /PRIVATE/);
      assert.match(JSON.stringify(projectMessages([assistant(call('c', name, args)), saved(end('c', name, 'PRIVATE'))])), /PRIVATE/);
    }
  }
  for (const output of ['-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE', 'Authorization: Bearer PRIVATE', '{"apiKey":"PRIVATE"}']) {
    const feed = createToolFeed();
    feed.accept(start('c', 'read', { path: 'settings.json' }));
    const [card] = feed.accept(end('c', 'read', output));
    assert.equal(card.resultText, output);
  }
});

test('later partials and terminal output remain visible after credential-like text', () => {
  const feed = createToolFeed();
  feed.accept(start('log', 'bash', { command: 'inspect-log' }));
  const partial = content => feed.accept({ type: 'tool_execution_update', toolCallId: 'log', toolName: 'bash',
    partialResult: { content: [text(content)] } });
  assert.equal(partial('Authorization:')[0].progress, 'Authorization:');
  assert.equal(partial('PRIVATE')[0].progress, 'PRIVATE');
  assert.equal(feed.accept(end('log', 'bash', 'PRIVATE'))[0].resultText, 'PRIVATE');
});

test('tool-only history has no blank assistant bubble before or after the card', () => {
  const rows = projectMessages([assistant(text('  '), call('a', 'read', { path: 'marker.txt' }), text('\n')),
    saved(end('a', 'read', 'visible'))]);
  assert.deepEqual(rows.map(row => [row.role, row.resultText]), [['tool', 'visible']]);
});

test('tool card projections keep target, progress, diff lifecycle, and limits explicit', () => {
  const feed = createToolFeed();
  const startEvent = { type: 'tool_execution_start', toolCallId: 'e', toolName: 'edit', args: { path: 'src/main.js' } };
  const [started] = feed.accept(startEvent);
  assert.equal(started.primaryTarget, 'src/main.js');
  const partial = { type: 'tool_execution_update', toolCallId: 'e', toolName: 'edit',
    partialResult: { content: [text('Applying patch…')] } };
  const [running] = feed.accept({ ...partial, args: { path: 'src/main.js' } });
  assert.equal(running.progress, 'Applying patch…');
  const proposals = [{ path: 'src/main.js', diff: '-old\n+new' }];
  const [proposed] = feed.accept({ type: 'tool_stream_update', toolCallId: 'e', toolName: 'edit', update: { files: proposals } });
  assert.equal(proposed.editChanges.kind, 'proposed');
  assert.equal(proposed.editChanges.files[0].diff, '-old\n+new');

  const [failed] = feed.accept({ type: 'tool_execution_end', toolCallId: 'e', toolName: 'edit', isError: true,
    result: { content: [text('denied')], details: { perFileResults: [{ path: 'src/main.js', diff: '+must not be applied' }] } } });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.editChanges.kind, 'proposed');
  assert.doesNotMatch(JSON.stringify(failed), /must not be applied/);

  const appliedFeed = createToolFeed();
  appliedFeed.accept(startEvent);
  const [applied] = appliedFeed.accept({ type: 'tool_execution_end', toolCallId: 'e', toolName: 'edit', result: {
    content: [text('Updated')], details: { perFileResults: [{ path: 'src/main.js', diff: '-old\n+new', success: true },
      { path: '.env', diff: '+secret=abc', success: true }] },
  } });
  assert.equal(applied.editChanges.kind, 'applied');
  assert.deepEqual(applied.editChanges.files.map(file => [file.path, file.diff]),
    [['src/main.js', '-old\n+new'], ['.env', '+secret=abc']]);

  const limited = createToolFeed();
  limited.accept(startEvent);
  const [oversized] = limited.accept({ type: 'tool_stream_update', toolCallId: 'e', toolName: 'edit',
    update: { files: [null, { path: {}, diff: '+bad' }, ...Array.from({ length: 10 }, (_, i) => ({ path: `f${i}`, diff: '+x'.repeat(800) }))] } });
  assert.equal(oversized.editChanges.files.length, 3);
  assert.equal(oversized.editChanges.truncated, true);
  assert.ok(oversized.editChanges.files.reduce((n, file) => n + file.path.length + file.diff.length, 0) <= 4096);
});
test('task tool jobs are safely projected through partial and completed evidence', () => {
  const feed = createToolFeed();
  const jobs = [
    { type: 'task', id: 'job-1', agentUrlId: 'scout-a', label: 'Scout', intent: 'Inspect renderer',
      status: 'completed', durationMs: 1234, resultText: 'Found the saved panel.' },
    { type: 'task', id: 'job-2', label: 'Review', intent: 'Review wiring', status: 'running' },
    { type: 'read', id: 'not-task', status: 'completed' },
    { type: 'task', id: 'bad-status', intent: 'skip', status: 'queued' },
  ];
  const [partial] = feed.accept({ type: 'tool_execution_update', toolCallId: 'wait-1', toolName: 'wait',
    partialResult: { content: [text('Waiting')], details: { jobs } } });
  assert.deepEqual(partial.children, [
    { key: 'job-1', status: 'completed', name: 'job-1', task: 'Inspect renderer',
      result: 'Found the saved panel.', durationMs: 1234 },
    { key: 'job-2', status: 'running', name: 'job-2', task: 'Review wiring' },
  ]);
  const [complete] = feed.accept({ type: 'tool_execution_end', toolCallId: 'wait-1', toolName: 'wait',
    result: { content: [text('Done')], details: { jobs } } });
  assert.deepEqual(complete.children, partial.children);
  const credentialFeed = createToolFeed();
  credentialFeed.accept({ type: 'tool_execution_update', toolCallId: 'w', toolName: 'wait',
    partialResult: { content: [text('Waiting')], details: { jobs } } });
  const [credentialJob] = credentialFeed.accept({ type: 'tool_execution_update', toolCallId: 'w', toolName: 'wait',
    partialResult: { content: [text('Authorization:')], details: { jobs } } });
  assert.equal(credentialJob.children.length, 2);
  const [task] = createToolFeed().accept({ type: 'tool_execution_end', toolCallId: 'task-1', toolName: 'task',
    result: { content: [text('Task complete')], details: { results: [
      { id: 'Outer.Child', agent: 'reviewer', task: 'Review changes', output: 'Looks good.', durationMs: 2000, exitCode: 0 },
      { id: 'child-4', agent: 'reviewer', task: 'Test failure', output: 'Failed.', exitCode: 1 },
      { id: 'unknown', agent: 'agent', task: 'Unknown status' },
    ] } } });
  assert.deepEqual(task.children, [
    { key: 'Outer.Child', name: 'Outer>Child', task: 'Review changes', status: 'completed',
      result: 'Looks good.', durationMs: 2000 },
    { key: 'child-4', name: 'child-4', task: 'Test failure', status: 'failed', result: 'Failed.' },
  ]);
});

test('late partials cannot override terminal cards', () => {
  const feed = createToolFeed();
  feed.accept({ type: 'tool_execution_start', toolCallId: 'x', toolName: 'bash', args: { command: 'safe' } });
  const [partial] = feed.accept({ type: 'tool_execution_update', toolCallId: 'x', toolName: 'bash',
    partialResult: { content: [text('Authorization:')] } });
  assert.equal(partial.progress, 'Authorization:');
  const [later] = feed.accept({ type: 'tool_execution_update', toolCallId: 'x', toolName: 'bash',
    partialResult: { content: [text('late private material')] } });
  assert.equal(later.progress, 'late private material');
  const [terminal] = feed.accept({ type: 'tool_execution_end', toolCallId: 'x', toolName: 'bash',
    result: { content: [text('safe completed')] } });
  assert.equal(terminal.state, 'completed');
  assert.equal(terminal.resultText, 'safe completed');
  assert.equal(terminal.progress, 'safe completed');
  assert.deepEqual(feed.accept({ type: 'tool_stream_update', toolCallId: 'x', toolName: 'bash',
    update: { text: 'conflict' } }), []);
});
test('tool view links only safe-helper targets and result snippets while preserving disclosure state', () => {
  class Node {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.className = '';
      this.classList = { add: name => { this.className = `${this.className} ${name}`.trim(); },
        contains: name => this.className.split(' ').includes(name) };
      this.attributes = {};
      this.dataset = {};
      this.open = false;
    }
    append(...nodes) { this.children.push(...nodes); for (const node of nodes) node.parentElement = this; }
    setAttribute(name, value) { this.attributes[name] = value; }
    focus() { this.ownerDocument.activeElement = this; }
    closest(selector) { return selector === 'summary' && this.tagName === 'SUMMARY' ? this : null; }
    contains(node) { return this === node || this.children.some(child => child.contains?.(node)); }
    replaceWith(node) {
      const index = this.parentElement.children.indexOf(this);
      this.parentElement.children[index] = node;
      node.parentElement = this.parentElement;
      this.parentElement = null;
    }
    get childElementCount() { return this.children.length; }
    get isConnected() {
      let cur = this;
      while (cur.parentElement) cur = cur.parentElement;
      return cur === this.ownerDocument.root;
    }
    addEventListener(type, fn) { (this.listeners ||= {})[type] = [...(this.listeners?.[type] || []), fn]; }
    dispatchEvent(type) { for (const fn of this.listeners?.[type] || []) fn({ target: this }); }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    after(...nodes) {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      for (const n of nodes) { n.remove?.(); n.parentElement = this.parentElement; }
      this.parentElement.children.splice(idx + 1, 0, ...nodes);
    }
    querySelector(selector) {
      if (selector === ':scope > .tool-card-presenter') return this.children.find(node => node.className.split(' ').includes('tool-card-presenter')) || null;
      if (selector === 'details') return this.descendants().find(node => node.tagName === 'DETAILS') || null;
      if (selector === '.tool-card-details > summary') {
        const details = this.descendants().find(node => node.className.split(' ').includes('tool-card-details'));
        return details?.children.find(node => node.tagName === 'SUMMARY') || null;
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return this.descendants().find(node => node.className?.split(' ').includes(cls)) || null;
      }
      return null;
    }
    querySelectorAll(selector) {
      if (selector === '.tool-card-details > summary') {
        const summary = this.querySelector(selector);
        return summary ? [summary] : [];
      }
      if (selector === '.tool-card-content a') {
        const content = this.querySelector('.tool-card-content');
        return content ? content.descendants().filter(node => node.tagName === 'A') : [];
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return this.descendants().filter(node => node.className?.split(' ').includes(cls));
      }
      return [];
    }
    descendants() { return this.children.flatMap(node => [node, ...(node.descendants?.() || [])]); }
  }
  const document = {
    activeElement: null,
    createElement(tag) { return new Node(tag, document); },
    createTextNode(value) { return { textContent: value, contains: () => false }; },
  };
  const turns = new Node('ol', document);
  turns.scrollTop = 22;
  const item = new Node('li', document);
  turns.append(item);
  const linkedTargets = [], linkedResults = [];
  const window = {
    document,
    createSafeChatLink(url, label) {
      linkedTargets.push([url, label]);
      const link = document.createElement('a');
      link.textContent = label;
      return link;
    },
    appendChatLinkedText(parent, value) {
      linkedResults.push(value);
      parent.append(document.createTextNode(value), document.createElement('a'));
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./tool-view.js'), 'utf8'), { window });
  const view = window.createToolView({ turns, toolCards: new Map([['t', item]]) });
  const base = { toolCallId: 't', name: 'read', state: 'running', primaryTarget: 'https://example.test/path',
    argumentsText: 'url: https://argument.test', resultText: 'See https://result.test/path', images: [] };
  view.putTool(base);
  const first = item.querySelector(':scope > .tool-card-presenter');
  const firstDetails = first.querySelector('details');
  firstDetails.open = true;
  first.querySelector('.tool-card-details > summary').focus();
  view.putTool({ ...base, progress: 'Step 1' });
  const withProgress = item.querySelector(':scope > .tool-card-presenter');
  const detailsWithProgress = withProgress.querySelector('details');
  detailsWithProgress.open = true;
  const summaryWithProgress = withProgress.querySelector('.tool-card-details > summary');
  summaryWithProgress.focus();
  const targetsBeforeNarrow = linkedTargets.length;
  const resultsBeforeNarrow = linkedResults.length;
  view.putTool({ ...base, progress: 'Step 2' });
  view.putTool({ ...base, progress: 'Step 3' });
  const afterNarrow = item.querySelector(':scope > .tool-card-presenter');
  assert.equal(afterNarrow, withProgress, 'progress-only update reuses presenter element');
  assert.equal(afterNarrow.querySelector('details').open, true);
  assert.equal(document.activeElement, summaryWithProgress);
  assert.equal(turns.scrollTop, 22);
  assert.equal(afterNarrow.descendants().find(n => n.className === 'tool-card-progress').textContent, 'Step 3');
  assert.equal(linkedTargets.length, targetsBeforeNarrow, 'progress-only update skips safe-link rebuild');
  assert.equal(linkedResults.length, resultsBeforeNarrow, 'progress-only update skips result link rebuild');
  view.putTool({ ...base, resultText: 'Updated plain result text' });
  const updated = item.querySelector(':scope > .tool-card-presenter');
  assert.notEqual(updated, withProgress, 'result change triggers full rebuild');
  assert.equal(updated.querySelector('details').open, true);
  assert.equal(document.activeElement, updated.querySelector('.tool-card-details > summary'));
  assert.equal(turns.scrollTop, 22);
  assert.equal(linkedTargets.length, targetsBeforeNarrow + 1);
  assert.equal(linkedResults.at(-1), 'Updated plain result text');
  const truncatedTarget = `https://example.test/${'x'.repeat(200)}`.slice(0, 160);
  view.putTool({ ...base, primaryTarget: truncatedTarget,
    resultText: `See https://clipped.test/${'x'.repeat(200)}\n[Preview truncated]` });
  assert.equal(linkedTargets.length, targetsBeforeNarrow + 1);
  assert.equal(linkedResults.at(-1), 'Updated plain result text');
  view.putTool({ toolCallId: 't', name: 'wait', state: 'completed', children: [
    { key: 'NumericLabels', name: 'NumericLabels', status: 'completed', durationMs: 4600 },
    { key: 'PointerCancel', status: 'running' },
    { key: 'TidalHue', status: 'running' },
  ] });
  const outcome = item.descendants().find(node => node.className === 'tool-child-outcome');
  assert.deepEqual(outcome.children.map(node => node.textContent), ['NumericLabels', 'done', '· 4.6s']);
  assert.equal(item.descendants().find(node => node.className === 'tool-child-running').textContent, '2 still running');
});

test('conversation activity and tool view compose one compact feed with issue counts, live timing, and history chunks', () => {
  class FakeNode {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.className = '';
      this.classList = {
        add: name => { this.className = `${this.className} ${name}`.trim(); },
        contains: name => this.className.split(' ').includes(name),
      };
      this.attributes = {};
      this.dataset = {};
      this.open = false;
      this.hidden = false;
      this.textContent = '';
      this.title = '';
      this.listeners = {};
    }
    get childElementCount() { return this.children.length; }
    get isConnected() {
      let cur = this;
      while (cur.parentElement) cur = cur.parentElement;
      return cur === this.ownerDocument.root;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node.parentElement) node.remove?.();
        node.parentElement = this;
        this.children.push(node);
      }
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    after(...nodes) {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      for (const node of nodes) {
        if (node.parentElement) node.remove?.();
        node.parentElement = this.parentElement;
      }
      this.parentElement.children.splice(idx + 1, 0, ...nodes);
    }
    replaceWith(node) {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (node.parentElement) node.remove?.();
      this.parentElement.children[idx] = node;
      node.parentElement = this.parentElement;
      this.parentElement = null;
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    getAttribute(name) { return this.attributes[name]; }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatchEvent(type) { for (const fn of this.listeners[type] || []) fn({ target: this }); }
    focus() { this.ownerDocument.activeElement = this; }
    closest(selector) { return selector === 'summary' && this.tagName === 'SUMMARY' ? this : null; }
    contains(node) { return this === node || this.children.some(child => child.contains?.(node)); }
    descendants() { return this.children.flatMap(node => [node, ...(node.descendants?.() || [])]); }
    querySelector(selector) {
      if (selector === ':scope > .tool-card-presenter') return this.children.find(n => n.className.split(' ').includes('tool-card-presenter')) || null;
      if (selector === 'details') return this.descendants().find(n => n.tagName === 'DETAILS') || null;
      if (selector === '.tool-card-details > summary') {
        const d = this.descendants().find(n => n.className.split(' ').includes('tool-card-details'));
        return d?.children.find(n => n.tagName === 'SUMMARY') || null;
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return this.descendants().find(n => n.className?.split(' ').includes(cls)) || null;
      }
      return null;
    }
    querySelectorAll(selector) {
      if (selector === '.tool-card-details > summary') {
        const s = this.querySelector(selector);
        return s ? [s] : [];
      }
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        return this.descendants().filter(n => n.className?.split(' ').includes(cls));
      }
      return [];
    }
  }

  let now = 1000;
  let intervalFn = null;
  let intervalCleared = 0;
  const document = {
    activeElement: null,
    root: null,
    createElement(tag) { return new FakeNode(tag, document); },
    createTextNode(value) { return { textContent: value, contains: () => false }; },
  };
  const turns = new FakeNode('ol', document);
  document.root = turns;
  const window = { document };
  const sandbox = {
    window,
    document,
    performance: { now: () => now },
    setInterval(fn) { intervalFn = fn; return 1; },
    clearInterval() { intervalFn = null; intervalCleared++; },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('./tool-view.js'), 'utf8'), sandbox);
  vm.runInNewContext(fs.readFileSync(require.resolve('../chat/conversation-activity.js'), 'utf8'), sandbox);

  const toolCards = new Map();
  const view = window.createToolView({ turns, toolCards });
  const activity = window.createConversationActivity({ turns, onImage: () => {} });
  const put = update => {
    let entry = toolCards.get(update.toolCallId);
    if (!entry) {
      const item = document.createElement('li');
      item.dataset.toolCallId = update.toolCallId;
      item.dataset.toolName = update.name;
      toolCards.set(update.toolCallId, entry = { item });
    }
    entry.item.dataset.toolState = update.state;
    entry.update = update;
    view.putTool(update);
    activity.tool(update, entry.item);
    return entry.item;
  };

  // Live group: read-1 and edit-2 with progress, completion, denial, repeated terminal update
  const user1 = document.createElement('li');
  turns.append(user1);
  activity.start(user1);
  put({ toolCallId: 'read-1', name: 'read', state: 'running', primaryTarget: 'src/a.js', progress: 'Opening…' });
  now = 1600;
  put({ toolCallId: 'read-1', name: 'read', state: 'running', primaryTarget: 'src/a.js', progress: 'Reading…' });
  now = 2100;
  put({ toolCallId: 'edit-2', name: 'edit', state: 'running', primaryTarget: 'src/b.js', intent: 'Patch b' });

  const group1 = activity.current;
  assert.equal(group1.details.open, false, 'outer disclosure starts closed');
  assert.equal(group1.root.querySelectorAll('.tool-trace').length, 0, 'no second timeline');
  assert.equal(group1.count.textContent, ' · 2 calls');
  assert.equal(group1.issues.hidden, true);
  assert.equal(group1.title.textContent, 'edit · src/b.js');

  // Toggle open while running refreshes live row times
  now = 2800;
  group1.details.open = true;
  group1.details.dispatchEvent('toggle');
  const readRow = toolCards.get('read-1').item;
  const editRow = toolCards.get('edit-2').item;
  assert.equal(readRow.querySelector('.tool-card-time').textContent, '1.8s');
  assert.equal(editRow.querySelector('.tool-card-time').textContent, '<1s');
  assert.equal(readRow.querySelector('.tool-card-time').hidden, false);

  // Tick while open updates running row times
  now = 3300;
  intervalFn();
  assert.equal(readRow.querySelector('.tool-card-time').textContent, '2.3s');

  // First completes (progress hidden when resultText exists), second denied, repeated terminal update
  now = 3500;
  put({ toolCallId: 'read-1', name: 'read', state: 'completed', primaryTarget: 'src/a.js', progress: 'done', resultText: 'FILE_BODY' });
  assert.equal(readRow.querySelector('.tool-card-progress'), null, 'no duplicated terminal progress');
  assert.equal(readRow.querySelector('.tool-card-state').textContent, 'Done');
  assert.equal(readRow.querySelector('.tool-card-time').textContent, '2.5s');

  now = 4100;
  put({ toolCallId: 'edit-2', name: 'edit', state: 'denied', primaryTarget: 'src/b.js', resultText: 'Tool call denied by user: edit' });
  // Repeated terminal update must not double-count calls or issues
  put({ toolCallId: 'edit-2', name: 'edit', state: 'denied', primaryTarget: 'src/b.js', resultText: 'Tool call denied by user: edit' });

  assert.equal(group1.count.textContent, ' · 2 calls');
  assert.equal(group1.issues.textContent, ' · 1 issue');
  assert.equal(group1.issues.hidden, false);
  assert.equal(group1.issues.title, 'Denied: 1');
  const summaries = group1.body.querySelectorAll('.tool-card-summary');
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0].querySelector('.tool-card-name').textContent, 'read');
  assert.equal(summaries[1].querySelector('.tool-card-name').textContent, 'edit');
  assert.equal(summaries[1].querySelector('.tool-card-state').textContent, 'Denied');

  // Interruption in a new group + older chunk rendering while live group is active
  activity.finish();
  assert.equal(group1.details.open, true, 'user-opened group stays open on finish');

  now = 5000;
  const user2 = document.createElement('li');
  turns.append(user2);
  const liveGroup = activity.start(user2);
  put({ toolCallId: 'live-1', name: 'bash', state: 'running', intent: 'Run check' });
  assert.equal(liveGroup.title.textContent, 'bash · Run check');

  // Render an older history chunk while liveGroup is active
  activity.withHistoryChunk(() => {
    const oldUser = document.createElement('li');
    turns.append(oldUser);
    activity.start(oldUser);
    put({ toolCallId: 'old-1', name: 'read', state: 'completed', primaryTarget: 'old.txt', resultText: 'OLD' });
    activity.finish(undefined, true);
    const oldRow = toolCards.get('old-1').item;
    assert.equal(oldRow.querySelector('.tool-card-time').hidden, true, 'unknown saved duration stays hidden');
    assert.equal(activity.current.title.textContent, 'Processed', 'unknown saved group duration renders Processed');
  });

  // Live group restored and still receives updates without creating a second group
  assert.equal(activity.current, liveGroup);
  assert.ok(intervalFn, 'live clock restarted after history chunk');
  now = 6200;
  put({ toolCallId: 'live-1', name: 'bash', state: 'interrupted' });
  assert.equal(liveGroup.issues.textContent, ' · 1 issue');
  assert.equal(liveGroup.issues.title, 'Interrupted: 1');
  assert.equal(toolCards.get('live-1').item.querySelector('.tool-card-empty').textContent, 'No additional output.');
  activity.finish();

  // Empty / no-tool turn
  const user3 = document.createElement('li');
  turns.append(user3);
  const emptyGroup = activity.start(user3);
  assert.equal(emptyGroup.count.hidden, true);
  assert.equal(emptyGroup.issues.hidden, true);
  assert.equal(emptyGroup.clock.hidden, false);
  activity.finish(2000);
  assert.equal(emptyGroup.title.textContent, 'Processed for 2s');
  assert.equal(emptyGroup.clock.hidden, true);
  assert.equal(emptyGroup.details, undefined, 'no-tool turn stays status-only');
});

test('display and tool previews retain code, credential-like values and credential paths', () => {
  const { displayText } = require('./tool-feed.cjs');
  const samples = [
    'tokens: 1234, totalTokens: 500, input_tokens: 100, max_tokens = 4096',
    'address token = msg.sender;',
    'if (token == address(0)) revert();',
    'tokenAddress: 0x1234567890abcdef1234567890abcdef12345678',
    'tokenAmount: uint256',
    'interface Opts { password: string; secret: boolean; token: null; cookieBanner: false; }',
    'const empty = { token: "", secret: [] };',
    'git remote add origin ssh://git@github.com/org/repo.git',
    'Authorization:',
    'Authorization: Bearer secret-value',
    'Authorization: Basic dXNlcjpwYXNz',
    'token=PRIVATE_SENTINEL',
    'token=secret',
    '{"apiKey":"PRIVATE"}',
    'password="hunter2"',
    'secret=abc',
    'access_token: ghp_1234567890abcdef1234567890',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'https://user:pass@example.com/repo',
    'sk-proj-1234567890abcdef1234567890',
  ];
  for (const sample of samples) {
    assert.equal(displayText(sample), sample, `expected text to be preserved: ${sample}`);
  }
  assert.equal(displayText('\u001b[31mred\u001b[0m\u0007'), 'red');

  for (const [toolName, args] of [
    ['read', { path: 'src/auth/login.ts' }],
    ['read', { path: 'contracts/tokens/ERC20.sol' }],
    ['bash', { command: 'grep -rn token src/' }],
  ]) {
    const feed = createToolFeed();
    const [card] = feed.accept(start('safe-call', toolName, args));
    const [key, value] = Object.entries(args)[0];
    assert.equal(card.argumentsText, `${key}: ${value}`);
  }

  for (const filePath of ['.env', '.env.local', '/home/user/.ssh/id_ed25519:1', 'service-identity.pem', 'config/credentials.json', 'auth.json']) {
    const feed = createToolFeed();
    const [card] = feed.accept(start('secret-file', 'read', { path: filePath }));
    assert.equal(card.argumentsText, `path: ${filePath}`);
    assert.equal(card.primaryTarget, filePath);
  }
});
