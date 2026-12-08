'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

class Element {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.listeners = {};
    this.style = { setProperty() {} };
    this.classList = { toggle() {} };
    this.attributes = {};
    this.hidden = false;
  }
  set textContent(value) { this.children = []; this._text = String(value); }
  get textContent() { return `${this._text || ''}${this.children.map(child => child.textContent).join('')}`; }
  append(...items) { this.children.push(...items); }
  replaceChildren(...items) { this.children = items; this._text = ''; }
  addEventListener(type, callback) { this.listeners[type] = callback; }
  click() { this.listeners.click?.({ preventDefault() {} }); }
  setAttribute(name, value) { this.attributes[name] = value; }
  focus() {}
  closest(selector) { return selector === '.timeline' ? this.timeline : null; }
  querySelector(selector) { return selector === '.activity-dismiss' ? this.dismiss : null; }
}

test('selected child detail survives a token refresh for the same session child', async () => {
  const names = ['subagents-status', 'subagents-list', 'subagent-detail', 'subagent-task',
    'subagent-progress', 'subagent-transcript', 'subagent-more', 'subagent-result',
    'subagent-steer-form', 'subagent-steer-text', 'subagent-stop', 'activity-trigger',
    'activity-popover', 'activity-summary', 'activity-list', 'activity-subagents-heading'];
  const elements = new Map(names.map(name => [name, new Element()]));
  elements.get('activity-popover').timeline = new Element();
  elements.get('activity-popover').dismiss = new Element();
  const document = {
    getElementById: id => elements.get(id),
    createElement: tag => new Element(tag),
  };
  const window = {};
  const source = fs.readFileSync(path.join(__dirname, 'renderer.js'), 'utf8');
  vm.runInNewContext(source, { window, document, ResizeObserver: class { observe() {} }, Set });
  const scope = { sessionId: 'session-1', handle: 1, owner: 1 };
  const child = { key: 'agent-1', token: 'old-token', name: 'Scout', task: 'Initial task',
    status: 'running', progress: null, result: '', transcriptAvailable: false };
  const view = window.createSubagentsView({
    listChildren: async () => [child], readChild: async () => ({ status: 'unavailable' }),
    steerChild: async () => ({}), stopChild: async () => ({}),
  });
  view.setScope(scope, true);
  await new Promise(resolve => setImmediate(resolve));
  elements.get('subagents-list').children[0].children[0].click();
  assert.equal(elements.get('subagent-task').textContent, 'Initial task');
  view.update([{ ...child, token: 'new-token', task: 'Refreshed task', status: 'completed', result: 'Finished result' }], scope);
  assert.equal(elements.get('subagent-detail').hidden, false);
  assert.equal(elements.get('subagent-task').textContent, 'Refreshed task');
  assert.equal(elements.get('subagent-result').textContent, 'Finished result');
  view.setHistory('session-1', [{
    key: 'saved-child', name: 'Saved scout', task: 'Historical active-branch task',
    status: 'completed', durationMs: 2400, result: 'Saved result is read-only.',
  }]);
  const historical = elements.get('subagents-list').children.find(row =>
    row.textContent.includes('Historical active-branch task'));
  historical.children[0].click();
  assert.equal(elements.get('subagent-result').textContent, 'Saved result is read-only.');
  assert.equal(elements.get('subagent-stop').hidden, true);
  assert.equal(elements.get('subagent-steer-form').hidden, true);
  view.setHistory('other-session', [{ key: 'wrong-session', status: 'completed' }]);
  assert.equal(elements.get('subagents-list').children.length, 2);
  view.setHistory('session-1', []);
  assert.equal(elements.get('subagents-list').children.length, 1);
  assert.match(elements.get('subagents-list').textContent, /Refreshed task/);
  assert.equal(elements.get('subagent-detail').hidden, true);
  view.setScope({ sessionId: 'session-2', handle: 2, owner: 2 }, false);
  assert.equal(elements.get('subagents-list').children.length, 0);
});
