const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const { quoteDraft } = require('./selection-actions.js');

function fixture(callbacks) {
  const elements = new Map();
  const element = () => ({
    value: '', maxLength: 10000, children: [], listeners: {}, classList: { add() {}, toggle() {} },
    focus() {}, closest() {}, setAttribute() {}, setSelectionRange() {}, getClientRects() { return [{}]; },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren() { this.children = []; },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    click() { this.listeners.click?.(); },
    get textContent() { return (this.text || '') + this.children.map(child => child.textContent).join(' '); },
    set textContent(text) { this.text = text; }
  });
  const node = name => {
    if (!elements.has(name)) elements.set(name, element());
    return elements.get(name);
  };
  const window = { quoteChatSelectionDraft: quoteDraft, renderMessageText: (target, answer) => { target.textContent = answer; } };
  const document = { getElementById: node, createElement: element };
  runInNewContext(fs.readFileSync(path.join(__dirname, 'side-chat-panel.js'), 'utf8'), { window, document, setTimeout });
  const panel = window.createSideChatPanel(callbacks);
  panel.setAvailable(true);
  return { panel, node: name => node('side-chat-' + name) };
}

test('failed side-chat admission preserves text and attachments; old events cannot reopen a completed answer', async () => {
  const record = { id: 'fixture', question: 'Ask', answer: '', status: 'running', createdAt: 1, updatedAt: 1 };
  let resolveHistory;
  const calls = [];
  const { panel, node } = fixture({
    onLoadHistory: () => new Promise(resolve => { resolveHistory = resolve; }),
    onCompleteFiles: async () => ['fixture.txt'],
    onAsk: async request => {
      calls.push(request);
      if (calls.length === 1) throw new Error('Disconnected');
      panel.ingestRecord({ ...record, status: 'complete', answer: 'Settled', updatedAt: 2 });
      return { status: 'started', record };
    },
  });
  node('input').value = 'Ask';
  node('attach').click();
  await new Promise(resolve => setImmediate(resolve));
  node('file-menu').children.at(-1).click();
  const history = panel.refreshHistory();
  node('send').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('input').value, 'Ask');
  assert.match(node('files').textContent, /fixture\.txt/);
  assert.match(node('status').textContent, /Could not run/);
  node('send').click();
  await new Promise(resolve => setImmediate(resolve));
  resolveHistory({ status: 'ready', records: [record] });
  await history;
  panel.ingestDelta('fixture', ' Stale');
  assert.equal(calls.length, 2);
  assert.deepEqual(Array.from(calls[1].files), ['fixture.txt']);
  assert.match(node('feed').textContent, /Settled/);
  assert.doesNotMatch(node('feed').textContent, /Stale|Thinking/);
  assert.equal(node('input').disabled, false);
  assert.equal(node('input').value, '');
  assert.equal(node('files').hidden, true);
});

test('running side history without a live request is recoverable and an old chat cannot change the new one', async () => {
  const record = { id: 'old', question: 'Old', answer: '', status: 'running', createdAt: 1, updatedAt: 1 };
  const { panel, node } = fixture({ onLoadHistory: async () => ({ status: 'ready', records: [{ ...record }] }) });
  await panel.refreshHistory();
  assert.match(node('feed').textContent, /interrupted/);
  assert.equal(node('input').disabled, false);
  const delayed = panel.refreshHistory();
  panel.reset();
  node('input').value = 'New chat draft';
  await delayed;
  assert.doesNotMatch(node('feed').textContent, /Old/);
  assert.equal(node('input').value, 'New chat draft');
});

test('quote staging keeps the draft, attachments and chosen topic, and never submits', async () => {
  const record = { id: 'topic', question: 'Existing topic', answer: 'yes', status: 'complete', createdAt: 1, updatedAt: 1 };
  const newer = { ...record, id: 'newer', createdAt: 2 };
  const calls = [];
  let pending;
  const { panel, node } = fixture({
    onLoadHistory: () => new Promise(resolve => { pending = resolve; }),
    onCompleteFiles: async () => ['fixture.txt'],
    onAsk: async (request, stillCurrent) => {
      assert.equal(stillCurrent(), true);
      calls.push(request);
      return { status: 'started', record: { ...record, updatedAt: 3 } };
    },
  });
  panel.ingestRecord(record);
  node('input').value = 'My draft';
  node('attach').click();
  await new Promise(resolve => setImmediate(resolve));
  node('file-menu').children.at(-1).click();
  const refresh = panel.refreshHistory();
  assert.ok(panel.stageQuote('Selected words').value);
  assert.equal(calls.length, 0);
  assert.match(node('input').value, /^My draft\n\nSelected chat excerpt:/);
  assert.match(node('input').value, /> Selected words/);
  assert.match(node('files').textContent, /fixture\.txt/);
  pending({ status: 'ready', records: [newer, record] });
  await refresh;
  node('send').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].recordId, record.id);
  assert.deepEqual(Array.from(calls[0].files), ['fixture.txt']);
  assert.match(calls[0].question, /> Selected words/);
});

test('a quote staged before history loads stays a new topic; missing topic cannot silently retarget', async () => {
  const old = { id: 'old', question: 'Old', answer: 'yes', status: 'complete', createdAt: 1, updatedAt: 1 };
  const other = { ...old, id: 'other', question: 'Other' };
  let records = [old];
  const calls = [];
  const { panel, node } = fixture({
    onLoadHistory: async () => ({ status: 'ready', records }),
    onAsk: async request => { calls.push(request); return { status: 'error', message: 'Fixture refusal' }; }
  });
  panel.stageQuote('Fresh quote');
  await panel.refreshHistory();
  node('send').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].recordId, undefined);
  assert.match(node('input').value, /Fresh quote/);
  panel.reset();
  panel.ingestRecord(old);
  panel.stageQuote('Another quote');
  records = [other];
  await panel.refreshHistory();
  assert.match(node('status').textContent, /original topic is unavailable/i);
  assert.equal(node('send').disabled, true);
  node('send').click(); // Even a synthetic activation cannot send to 'other'.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  node('new-topic').click();
  node('send').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].recordId, undefined);
});

test('a side quote refuses unsafe/overlength input without editing any draft; scope guard expires on reset', async () => {
  let check, finish;
  const { panel, node } = fixture({
    onAsk: async (_req, stillCurrent) => {
      check = stillCurrent;
      return new Promise(resolve => { finish = resolve; });
    },
  });
  node('input').value = 'Preserve this';
  assert.match(panel.stageQuote('@secret.txt').message, /@/);
  assert.match(panel.stageQuote('a'.repeat(10000)).message, /shorter|limit/);
  assert.equal(node('input').value, 'Preserve this');
  assert.ok(panel.stageQuote('Safe').value);
  node('send').click();
  assert.equal(check(), true);
  panel.reset();
  node('input').value = 'New chat';
  assert.equal(check(), false);
  finish({ status: 'started' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node('input').value, 'New chat');
});

test('an explicit slash side question does not redirect a quotation already in the side composer', async () => {
  const old = { id: 'old', question: 'Old', answer: 'yes', status: 'complete', createdAt: 1, updatedAt: 1 };
  const newer = { ...old, id: 'newer', question: 'Separate', createdAt: 2 };
  const calls = [];
  const { panel, node } = fixture({
    onAsk: async request => {
      calls.push(request);
      if (calls.length === 1) {
        panel.ingestRecord(newer);
        return { status: 'started', record: newer };
      }
      return { status: 'error', message: 'Fixture refusal' };
    }
  });
  panel.ingestRecord(old);
  panel.stageQuote('Selected excerpt');
  await panel.askNewTopic('Separate native /btw');
  assert.match(node('input').value, /Selected excerpt/);
  node('send').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0].recordId, undefined);
  assert.equal(calls[1].recordId, 'old');
});
