const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');

function fixture(callbacks) {
  const elements = new Map();
  const element = () => ({
    value: '', children: [], listeners: {}, classList: { add() {}, toggle() {} },
    focus() {}, closest() {}, setAttribute() {},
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
  const window = { renderMessageText: (target, answer) => { target.textContent = answer; } };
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
