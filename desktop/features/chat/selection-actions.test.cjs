'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quoteDraft, readSelection, current } = require('./selection-actions.js');
const { fileMentions } = require('../files/file-mentions.cjs');

test('editable quote preserves draft and selected multiline text without a leading command', () => {
  assert.equal(quoteDraft('My original draft  ', 'a\nb  ').value,
    'My original draft  \n\nSelected chat excerpt:\n> a\n> b  \n\n');
  for (const excerpt of ['/btw ask', '!rm file', '$command', '^agent', '?question']) {
    const result = quoteDraft('', excerpt);
    assert.equal(result.value, 'Selected chat excerpt:\n> ' + excerpt + '\n\n');
    assert.deepEqual(fileMentions(result.value), []);
    assert.doesNotMatch(result.value.trimStart(), /^[\/!$^?]/u);
  }
});
test('quoted file/mention syntax and control characters fail closed without lossy conversion', () => {
  for (const excerpt of ['@foo.txt', 'copy `@foo`', '@"two words"', '@s:private', 'someone@example.org'])
    assert.match(quoteDraft('Existing', excerpt).message, /@/);
  assert.match(quoteDraft('Existing', '/skill:name').message, /skill/);
  assert.match(quoteDraft('Existing', 'unsafe\u202e').message, /control/);
  assert.match(quoteDraft('', ' ').message, /Select/);
  const length = quoteDraft('x', 'y').value.length;
  assert.ok(quoteDraft('x', 'y', length).value);
  assert.equal(quoteDraft('x', 'y', length - 1).value, undefined);
});

function selectionFixture({ role = 'assistant', interactive = false, crosses = false, text = 'selected' } = {}) {
  const turns = {};
  const row = { parentElement: turns, dataset: { role } };
  const body = { parentElement: row, isConnected: true };
  const element = { closest(selector) { return selector === '.message-body' ? body : null; } };
  const start = { nodeType: 3, parentElement: element };
  const end = crosses ? { nodeType: 3, parentElement: { closest() { return null; } } } : start;
  const range = {
    startContainer: start, endContainer: end, startOffset: 0, endOffset: text.length,
    cloneContents() { return { querySelector: () => interactive ? {} : null }; },
    cloneRange() { return this; },
    toString() { return this.raw ?? text; },
  };
  return { turns, body, range, selection: { rangeCount: 1, isCollapsed: false, getRangeAt: () => range, toString: () => text } };
}

test('only one connected user or assistant message can supply selected text', () => {
  for (const role of ['user', 'assistant']) {
    const { turns, selection } = selectionFixture({ role });
    assert.equal(readSelection(selection, turns, 'chat').text, 'selected');
  }
  for (const options of [{ role: 'notice' }, { role: 'tool' }, { interactive: true }, { crosses: true },
    { text: 'x'.repeat(10001) }, { text: '  ' }]) {
    const { turns, selection } = selectionFixture(options);
    assert.equal(readSelection(selection, turns, 'chat'), null);
  }
});

test('a captured selection cannot survive changed scope, text, or message identity', () => {
  const { turns, range, body, selection } = selectionFixture();
  const capture = readSelection(selection, turns, 'chat');
  assert.ok(current(capture, turns, 'chat'));
  assert.equal(current(capture, turns, 'another'), false);
  assert.equal(current(undefined, turns, undefined), false);
  range.raw = 'replaced';
  assert.equal(current(capture, turns, 'chat'), false);
  range.raw = 'selected';
  body.isConnected = false;
  assert.equal(current(capture, turns, 'chat'), false);
});

test('toolbar mouse and keyboard actions consume the captured selection only in its original chat', () => {
  const { runInNewContext } = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  const { turns, body, range, selection: initial } = selectionFixture();
  body.parentElement.focus = () => {};
  let selected = initial, context = 'current chat', asked = 0, added = 0;
  const listeners = new Map(), queue = [];
  const box = { left: 120, right: 280, top: 150, bottom: 170, width: 160, height: 20 };
  range.commonAncestorContainer = range.startContainer;
  range.getClientRects = () => [box];
  turns.contains = node => node === range.startContainer;
  turns.getBoundingClientRect = () => ({ left: 0, right: 800, top: 0, bottom: 600 });
  turns.addEventListener = () => {};
  let document;
  function element() {
    return {
      children: [], style: {}, events: new Map(),
      setAttribute() {},
      addEventListener(type, fn) { this.events.set(type, fn); },
      append(child) { this.children.push(child); },
      contains(node) { return node === this || this.children.includes(node); },
      getBoundingClientRect: () => ({ width: 240, height: 30 }),
      focus() { document.activeElement = this; },
    };
  }
  document = { body: element(), createElement: element, activeElement: null,
    addEventListener(type, fn) { listeners.set(type, fn); } };
  const window = { innerWidth: 800, innerHeight: 600, getSelection: () => selected,
    requestAnimationFrame(fn) { queue.push(fn); return queue.length; }, addEventListener() {} };
  const collapsed = { rangeCount: 0, isCollapsed: true, removeAllRanges() {} };
  initial.removeAllRanges = () => { selected = collapsed; };
  runInNewContext(fs.readFileSync(path.join(__dirname, 'selection-actions.js'), 'utf8'), { window, document });
  const controller = window.createChatSelectionActions({ turns, getContext: () => context,
    addToChat(text) { assert.equal(text, 'selected'); added++; return { value: 'quote' }; },
    askInSideChat(text) { assert.equal(text, 'selected'); asked++; return { value: 'quote' }; },
    canAsk: () => true });
  const toolbar = document.body.children[0], [add, ask] = toolbar.children;
  const flush = () => { while (queue.length) queue.shift()(); };
  const select = () => { document.activeElement = null; selected = initial; listeners.get('selectionchange')(); flush(); };
  select();
  assert.equal(toolbar.hidden, false);
  assert.equal(toolbar.style.left, '120px');
  assert.equal(toolbar.style.top, '114px');
  assert.equal(added + asked, 0);
  add.events.get('click')();
  assert.equal(added, 1);
  assert.equal(toolbar.hidden, true);
  select();
  const key = { key: 'R', altKey: true, shiftKey: true, preventDefault() {}, stopPropagation() {} };
  listeners.get('keydown')(key);
  assert.equal(document.activeElement, add);
  toolbar.events.get('keydown')({ key: 'ArrowRight', preventDefault() {} });
  assert.equal(document.activeElement, ask);
  selected = collapsed;
  listeners.get('selectionchange')(); flush();
  assert.equal(toolbar.hidden, false);
  ask.events.get('click')();
  assert.equal(asked, 1);
  select();
  context = 'other chat';
  controller.refresh();
  ask.events.get('click')();
  assert.equal(toolbar.hidden, true);
  assert.equal(asked, 1);
});
