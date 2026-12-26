'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

class Element {
  constructor(tag = 'div', className = '') {
    this.tagName = tag;
    this.className = className;
    this.children = [];
    this.listeners = {};
    this.style = { setProperty() {} };
    this.classList = { toggle() {} };
    this.attributes = {};
    this.hidden = false;
    this.value = '';
  }
  set textContent(value) { this.children = []; this._text = String(value); }
  get textContent() { return `${this._text || ''}${this.children.map(child => child.textContent).join('')}`; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; this._text = ''; }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  dispatch(type, event = {}) { for (const callback of this.listeners[type] || []) callback({ preventDefault() {}, ...event }); }
  click() { this.dispatch('click'); }
  setAttribute(name, value) { this.attributes[name] = value; }
  focus() {}
  remove() { this.removed = true; }
  closest(selector) { return selector === '.timeline' ? this.timeline : null; }
  querySelector(selector) {
    if (selector === '.activity-dismiss') return this.dismiss;
    if (selector === 'label[for]') return this.label;
    const cls = selector.startsWith('.') ? selector.slice(1) : null;
    if (!cls) return null;
    return this.children.find(child => child.className.split(/\s+/).includes(cls)) ||
      this.children.map(child => child.querySelector?.(selector)).find(Boolean);
  }
  querySelectorAll(selector) {
    const match = selector.startsWith('.') ? selector.slice(1) : '';
    return this.children.flatMap(child => [
      ...(child.className?.split(/\s+/).includes(match) ? [child] : []),
      ...(child.querySelectorAll?.(selector) || []),
    ]);
  }
}

function detailTemplate() {
  const wrapper = new Element('div', 'subagent-detail');
  const task = new Element('h4', 'subagent-task');
  const progress = new Element('p', 'subagent-progress');
  const result = new Element('p', 'subagent-result');
  const transcript = new Element('div', 'subagent-transcript');
  const more = new Element('button', 'subagent-more');
  const form = new Element('form', 'subagent-steer-form');
  const label = new Element('label');
  const text = new Element('textarea', 'subagent-steer-text');
  const stop = new Element('button', 'subagent-stop');
  form.append(label, text);
  wrapper.append(task, progress, result, transcript, more, form, stop);
  wrapper.label = label;
  return wrapper;
}

function setup() {
  const names = ['subagents-status', 'subagents-list', 'activity-trigger', 'activity-popover',
    'activity-environment', 'activity-add', 'activity-summary', 'activity-list', 'activity-agents'];
  const elements = new Map(names.map(name => [name, new Element()]));
  const popover = elements.get('activity-popover');
  popover.timeline = new Element();
  popover.dismiss = new Element();
  elements.set('subagent-detail-template', {
    content: { cloneNode: () => ({
      querySelector: selector => selector === '.subagent-detail' ? detailTemplate() : null,
      firstElementChild: null,
    }) },
  });
  const document = { addEventListener() {}, getElementById: id => elements.get(id), createElement: tag => new Element(tag) };
  const window = {};
  const source = fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8');
  vm.runInNewContext(source, { window, document, ResizeObserver: class { observe() {} }, Set, Map, Promise });
  return { elements, createView: window.createSubagentsView };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const scope = { sessionId: 'session-1', workspaceKey: 'workspace-1', handle: 1, owner: 1 };

test('roster opens keyed independent details and updates the current live token', async () => {
  const { elements, createView } = setup();
  const opened = [];
  const calls = [];
  const children = [
    { key: 'child-a', token: 'a-old', name: 'Scout', task: 'Task A', status: 'running', canSteer: true, canStop: true, transcriptAvailable: true },
    { key: 'child-b', token: 'b-live', name: 'Scout', task: 'Task B', status: 'running', canSteer: true, canStop: true, transcriptAvailable: true },
  ];
  const view = createView({
    listChildren: async () => children,
    readChild: async (_scope, token) => ({ entries: [{ role: 'assistant', text: `transcript-${token}` }] }),
    steerChild: async (_scope, token, message) => { calls.push([token, message]); return { status: 'accepted' }; },
    stopChild: async (_scope, token) => { calls.push(['stop', token]); return { status: 'accepted' }; },
    onOpenChild: child => opened.push(child),
  });
  view.setScope(scope, true);
  await flush();
  const rowButtons = elements.get('subagents-list').children.map(item => item.children[0]);
  rowButtons[0].click();
  assert.equal(opened[0].key, 'child-a');
  assert.equal(opened[0].label, 'Scout');
  const panelA = new Element();
  const detailA = view.createDetail('child-a', panelA);
  const panelB = new Element();
  const detailB = view.createDetail('child-b', panelB);
  detailA.show(); detailB.show();
  await flush();
  assert.match(panelA.textContent, /Task A/);
  assert.match(panelB.textContent, /Task B/);
  assert.match(panelA.textContent, /transcript-a-old/);
  assert.match(panelB.textContent, /transcript-b-live/);

  const textareaA = panelA.querySelector('.subagent-steer-text');
  textareaA.value = 'draft for A';
  textareaA.dispatch('input');
  const formA = panelA.querySelector('.subagent-steer-form');
  formA.dispatch('submit');
  await flush();
  assert.deepEqual(calls[0], ['a-old', 'draft for A']);
  assert.equal(textareaA.value, '');

  children[0] = { ...children[0], token: 'a-new', task: 'Updated Task A' };
  view.update(children, scope);
  assert.match(panelA.textContent, /Updated Task A/);
  assert.match(panelB.textContent, /Task B/);
  textareaA.value = 'kept draft';
  textareaA.dispatch('input');
  detailA.show();
  detailB.show();
  assert.equal(textareaA.value, 'kept draft');
  assert.equal(panelB.querySelector('.subagent-task').textContent, 'Task B');
  detailA.dispose();
  assert.equal(panelB.querySelector('.subagent-task').textContent, 'Task B');
});

test('saved children open read-only and a different parent clears roster data', async () => {
  const { elements, createView } = setup();
  const view = createView({
    listChildren: async () => [], readChild: async () => ({ status: 'unavailable' }),
    steerChild: async () => { throw new Error('saved child must not steer'); },
    stopChild: async () => { throw new Error('saved child must not stop'); },
  });
  view.setScope(scope, true);
  view.setHistory('session-1', [{ key: 'saved-child', name: 'Saved scout', task: 'Historical task',
    status: 'completed', result: 'Saved result is read-only.' }]);
  const panel = new Element();
  const detail = view.createDetail('saved-child', panel);
  detail.show();
  assert.match(panel.textContent, /Saved result is read-only/);
  assert.equal(panel.querySelector('.subagent-stop').hidden, true);
  assert.equal(panel.querySelector('.subagent-steer-form').hidden, true);
  view.setHistory('other-session', [{ key: 'wrong-session', status: 'completed' }]);
  assert.equal(elements.get('subagents-list').children.length, 1);
  view.setScope({ sessionId: 'session-2', workspaceKey: 'workspace-2', handle: 2, owner: 2 }, false);
  assert.equal(elements.get('subagents-list').children.length, 0);
  assert.match(panel.textContent, /no longer available/i);
  detail.dispose();
});

test('late transcript and steer responses cannot overwrite a rotated token or newer draft', async () => {
  const { createView } = setup();
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  let transcriptA = deferred(), steerResponse = deferred();
  const reads = [], steers = [];
  let child = { key: 'same-child', token: 'old-token', name: 'Scout', task: 'Task',
    status: 'running', canSteer: true, transcriptAvailable: true };
  const view = createView({
    listChildren: async () => [child],
    readChild: (_scope, token) => { reads.push(token); return token === 'old-token' ?
      transcriptA.promise : Promise.resolve({ entries: [{ text: `transcript-${token}` }] }); },
    steerChild: (_scope, token, message) => { steers.push([token, message]); return steerResponse.promise; },
    stopChild: async () => ({}),
  });
  view.setScope(scope, true);
  await flush();
  const panel = new Element();
  const detail = view.createDetail('same-child', panel);
  detail.show();
  await flush();
  child = { ...child, token: 'current-token', task: 'Current task' };
  view.update([child], scope);
  await flush();
  transcriptA.resolve({ entries: [{ text: 'stale old transcript' }] });
  await flush();
  assert.equal(panel.querySelector('.subagent-task').textContent, 'Current task');
  assert.doesNotMatch(panel.querySelector('.subagent-transcript').textContent, /stale old transcript/);
  assert.match(panel.querySelector('.subagent-transcript').textContent, /transcript-current-token/);
  assert.deepEqual(reads.sort(), ['current-token', 'old-token']);

  const textarea = panel.querySelector('.subagent-steer-text');
  textarea.value = 'authored message'; textarea.dispatch('input');
  panel.querySelector('.subagent-steer-form').dispatch('submit');
  await flush();
  assert.equal(steers[0][0], 'current-token');
  textarea.value = 'newer unsent draft'; textarea.dispatch('input');
  steerResponse.resolve({ status: 'accepted' });
  await flush();
  assert.equal(textarea.value, 'newer unsent draft');
  detail.dispose();
});

test('a late roster snapshot cannot replace a push and unverified scope suspends mutations', async () => {
  const { elements, createView } = setup();
  let resolveList;
  const listPromise = new Promise(resolve => { resolveList = resolve; });
  const calls = [], removed = [];
  const child = { key: 'pushed-child', token: 'live-token', name: 'Live', task: 'Fresh task',
    status: 'running', canSteer: true, transcriptAvailable: false };
  const transient = { key: 'removed-child', token: 'removed-token', name: 'Removed', task: 'Remove me',
    status: 'running', canSteer: true, transcriptAvailable: false };
  const view = createView({
    listChildren: () => listPromise, readChild: async () => ({ entries: [] }),
    steerChild: async () => { calls.push('steer'); return { status: 'accepted' }; },
    stopChild: async () => { calls.push('stop'); return { status: 'accepted' }; },
    onRemoveChild: key => removed.push(key),
  });
  view.setScope(scope, true);
  view.update([child], scope);
  resolveList([]);
  view.update([child, transient], scope);
  view.update([child], scope);
  assert.deepEqual(removed, ['removed-child']);
  await flush();
  assert.match(elements.get('subagents-list').textContent, /Fresh task/);
  const panel = new Element();
  const detail = view.createDetail('pushed-child', panel);
  detail.show();
  view.setScope({ ...scope, handle: undefined }, false, 'Checking this chat');
  assert.match(panel.querySelector('.subagent-task').textContent, /Fresh task/);
  assert.equal(panel.querySelector('.subagent-steer-form').hidden, true);
  panel.querySelector('.subagent-steer-text').value = 'should not send';
  panel.querySelector('.subagent-steer-form').dispatch('submit');
  panel.querySelector('.subagent-stop').click();
  await flush();
  assert.deepEqual(calls, []);
});

test('revealing an existing native child token selects precisely that child and rejects rotated or retired tokens', async () => {
  const { createView } = setup(), opened = [];
  const children = [
    { key:'first', token:'token-1', name:'Scout', status:'running' },
    { key:'second', token:'token-2', name:'Scout', status:'running' },
  ];
  const view = createView({ listChildren:async () => children, onOpenChild:child => opened.push(child),
    readChild:assert.fail, steerChild:assert.fail, stopChild:assert.fail });
  view.setScope(scope,true); await flush();
  assert.equal(view.reveal('token-2'),true); assert.equal(opened[0].key,'second');
  view.update([{...children[1], token:'token-3'}],scope);
  assert.equal(view.reveal('token-2'),false);
  assert.equal(view.reveal('token-1'),false);
  assert.equal(view.reveal('token-3'),true);
  view.setScope(undefined,false);
  assert.equal(view.reveal('token-3'),false);
  assert.deepEqual(opened.map(x=>x.key),['second','second']);
});

test('first-turn native roster reveal is read-only before journal materialization and never crosses writer generations', () => {
  const { createView } = setup(), opened = [], panel = new Element();
  const view = createView({ listChildren:assert.fail, readChild:assert.fail, steerChild:assert.fail, stopChild:assert.fail,
    onOpenChild:child => opened.push(child) });
  const initial = { sessionId:'new-1', owner:22 };
  const rows = [{ key:'exact', token:'fresh-token', name:'Scout', task:'The selected task', status:'running',
    canSteer:true, canStop:true, transcriptAvailable:true }];
  view.setScope(initial,false);
  view.update(rows,{...initial, owner:21}); assert.equal(view.reveal('fresh-token'), false);
  view.update(rows,initial); assert.equal(view.reveal('fresh-token'),true);
  const detail = view.createDetail(opened[0].key,panel); detail.show();
  assert.match(panel.textContent,/The selected task/);
  assert.match(panel.textContent,/Transcript and controls require a verified chat/);
  assert.equal(panel.querySelector('.subagent-stop').hidden,true);
  assert.equal(panel.querySelector('.subagent-steer-form').hidden,true);
  view.setScope({...initial,owner:23},false); assert.equal(view.reveal('fresh-token'),false);
  detail.dispose();
});
