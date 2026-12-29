'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createWorkspaceShellHost } = require('./shell-host.cjs');
const { listSessionArchives } = require('../sessions/session-restore.cjs');

test('shell-host close awaits transport.close() and dispose-during-start closes late transport without leaking', async () => {
  let closeCalls = 0;
  let resolveTransportClose;
  let transportCloseFinished = false;
  const fakeTransport = {
    started: Promise.resolve({ started: true }),
    exited: new Promise(() => {}),
    stdout: Object.assign(new EventEmitter(), { pause() {}, resume() {} }),
    stderr: { resume() {} },
    resize() {},
    write() {},
    close() {
      closeCalls += 1;
      return new Promise(resolve => {
        resolveTransportClose = () => { transportCloseFinished = true; resolve(); };
      });
    },
  };
  const fakeSurface = {
    ready: Promise.resolve(),
    write() { return true; },
    onDrain() {},
    whenDrained: () => Promise.resolve(),
    show() { return true; },
    hide() {},
    dispose() {},
  };
  const host = createWorkspaceShellHost({
    drain: () => {},
    createSurface: () => fakeSurface,
    createTransport: async () => fakeTransport,
  });
  const doc = { isDestroyed: () => false, send() {} };
  const bound = host.bind(
    doc,
    { key: 'ws-1', cwd: '/tmp' },
    () => true,
    async () => 'ws-1',
    () => true,
    { tabs: [{ kind: 'terminal' }], active: 'terminal' },
  );
  const opened = await host.open(doc, bound.lease);
  assert.ok(opened.instance);
  await new Promise(resolve => setTimeout(resolve, 200));

  const closingPromise = host.close(doc, bound.lease, opened.instance, async () => true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(closeCalls >= 1, true);
  assert.equal(transportCloseFinished, false);
  resolveTransportClose();
  const closed = await closingPromise;
  assert.equal(closed.status, 'closed');
  assert.equal(transportCloseFinished, true);
  await host.shutdown();
});

test('workspace panels Delete, default Browser reveal, and explicit New tab selection', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'panels.js'), 'utf8');
  function makeEl(tag) {
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      attributes: new Map(),
      hidden: false,
      className: '',
      id: '',
      textContent: '',
      title: '',
      type: '',
      tabIndex: 0,
      parentNode: null,
      append(...nodes) {
        for (const n of nodes) { n.parentNode = el; el.children.push(n); }
      },
      insertBefore(node, ref) {
        node.parentNode = el;
        const i = ref ? el.children.indexOf(ref) : -1;
        if (i >= 0) el.children.splice(i, 0, node);
        else el.children.push(node);
      },
      remove() {
        if (!el.parentNode) return;
        const i = el.parentNode.children.indexOf(el);
        if (i >= 0) el.parentNode.children.splice(i, 1);
        el.parentNode = null;
      },
      setAttribute(k, v) { el.attributes.set(k, String(v)); },
      getAttribute(k) { return el.attributes.get(k); },
      _listeners: listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        let cur = el;
        while (cur) {
          for (const fn of cur._listeners.get(ev.type) || []) fn(ev);
          cur = ev.bubbles ? cur.parentNode : null;
        }
      },
      focus() {},
      closest() { return railEl; },
      contains(target) { return target === el || el.children.some(c => c.contains(target)); },
      scrollLeft: 0,
      scrollWidth: 100,
      clientWidth: 100,
      checkVisibility() { return true; },
      getBoundingClientRect() { return { left: 0, right: 100, width: 100, height: 30 }; },
      querySelector(sel) {
        if (sel === '.workspace-tab-close') return el.children.find(c => c.className === 'workspace-tab-close') || null;
        return null;
      },
      querySelectorAll() { return []; },
    };
    return el;
  }
  const railEl = makeEl('aside');
  const elements = {
    'workspace-tablist': makeEl('div'),
    'workspace-new-tab': makeEl('button'),
    'workspace-chooser': makeEl('section'),
    'git-panel': makeEl('section'),
    'reported-changes-panel': makeEl('section'),
    'files-panel': makeEl('section'),
    'subagents-panel': makeEl('section'),
    'terminal-panel': makeEl('section'),
    'browser-panel': makeEl('section'),
    'side-chat-panel': makeEl('section'),
    'autoresearch-panel': makeEl('section'),
    'audit-panel': makeEl('section'),
    'llama-panel': makeEl('section'),
  };
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    ResizeObserver: class { observe() {} disconnect() {} },
    document: {
      getElementById: id => elements[id] || null,
      createElement: makeEl,
      querySelectorAll: () => [],
      activeElement: null,
    },
  };
  vm.runInNewContext(source, sandbox);
  let saved = null;
  const panels = windowObj.createWorkspacePanels({
    files: { show() {}, hide() {} },
    git: { show() {}, hide() {} },
    terminal: { bind() {}, show() {}, hide() {}, activate() {}, async close() { return true; } },
    createDetail: () => ({ show() {}, hide() {}, dispose() {} }),
    save: (_lease, state) => { saved = state; },
  });
  panels.bind({
    status: 'ready',
    workspaceKey: 'wk-1',
    lease: 'lease-1',
    tabs: [{ kind: 'files' }, { kind: 'git' }],
    active: 'files',
  });
  const tabsEl = elements['workspace-tablist'];
  assert.equal(tabsEl.children.length, 2);

  // Dispatch Delete on .workspace-tab-close inside the first tab group
  const firstClose = tabsEl.children[0].querySelector('.workspace-tab-close');
  assert.ok(firstClose);
  firstClose.dispatchEvent({ type: 'keydown', key: 'Delete', bubbles: true, preventDefault() {} });
  await new Promise(setImmediate);
  assert.equal(tabsEl.children.length, 1);

  // Bind New tab and verify Delete does NOT close it
  panels.bind({
    status: 'ready',
    workspaceKey: 'wk-2',
    lease: 'lease-2',
    tabs: [{ kind: 'new' }],
    active: 'new',
  });
  assert.equal(tabsEl.children.length, 1);
  tabsEl.children[0].children[0].dispatchEvent({ type: 'keydown', key: 'Delete', bubbles: true, preventDefault() {} });
  await new Promise(setImmediate);
  assert.equal(tabsEl.children.length, 1);
  assert.ok(saved !== undefined);

  // First live Browser discovery replaces the lone default New tab, whether
  // discovered on bind after a background action or by a foreground update.
  const selection = () => tabsEl.children.map(g => [g.children[0].id, g.children[0].getAttribute('aria-selected')]);
  panels.bind({
    status: 'ready', workspaceKey: 'wk-3', lease: 'lease-3',
    tabs: [{ kind: 'new' }], active: 'new',
    browserState: { instance: 'already-open', url: 'https://example.test/' },
  });
  assert.deepEqual(selection(), [['tab-browser', 'true']]);
  panels.bind({status: 'ready', workspaceKey: 'wk-4', lease: 'lease-4', tabs: [{kind:'new'}], active: 'new'});
  panels.ensureBrowserTab();
  assert.deepEqual(selection(), [['tab-browser', 'true']]);
  elements['workspace-new-tab'].dispatchEvent({ type: 'click' });
  assert.deepEqual(selection(), [['tab-browser', 'false'], ['tab-new', 'true']]);
  panels.ensureBrowserTab();
  assert.deepEqual(selection(), [['tab-browser', 'false'], ['tab-new', 'true']]);
  panels.bind({
    status: 'ready', workspaceKey: 'wk-4', lease: 'lease-5',
    tabs: [{ kind: 'browser' }, { kind: 'new' }], active: 'new',
    browserState: { instance: 'already-open', url: 'https://example.test/' },
  });
  assert.deepEqual(selection(), [['tab-browser', 'false'], ['tab-new', 'true']]);
  let reveals = 0;
  panels.revealBrowser({showRail: () => reveals++});
  assert.equal(reveals, 0);
  assert.deepEqual(selection(), [['tab-browser', 'false'], ['tab-new', 'true']]);
  panels.revealBrowser({explicit: true, showRail: () => reveals++});
  assert.equal(reveals, 1);
  assert.deepEqual(selection(), [['tab-browser', 'true'], ['tab-new', 'false']]);
});

test('plan-card renders reopened pending plan with enabled actions and forwards reopened: true on click', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../chat/interactive/plan-card.js'), 'utf8');
  function makeEl(tag) {
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      children: [],
      dataset: {},
      hidden: true,
      disabled: false,
      textContent: '',
      title: '',
      className: '',
      type: '',
      open: false,
      parentNode: null,
      append(...nodes) { for (const n of nodes) { n.parentNode = el; el.children.push(n); } },
      replaceChildren(...nodes) { el.children = []; el.append(...nodes); },
      before() {},
      close() { el.open = false; },
      showModal() { el.open = true; },
      focus() {},
      setAttribute() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      click() { for (const fn of listeners.get('click') || []) fn(); },
      querySelector(sel) { return byId[sel.replace(/^#/, '')] || null; },
      querySelectorAll(sel) {
        if (sel === 'button') return el.children.filter(c => c.tagName === 'BUTTON');
        return [];
      },
    };
    return el;
  }
  const byId = {
    'plan-review-card': makeEl('section'),
    'plan-review-title': makeEl('h2'),
    'plan-review-content': makeEl('div'),
    'plan-review-options': makeEl('div'),
    'plan-review-status': makeEl('p'),
    'plan-reader': makeEl('dialog'),
    'expand-plan-review': makeEl('button'),
  };
  const windowObj = {};
  vm.runInNewContext(source, {
    window: windowObj,
    document: { getElementById: id => byId[id] || null, createElement: makeEl, body: makeEl('body') },
  });
  let received = null;
  const card = windowObj.createPlanReviewCard({
    root: byId['plan-review-card'],
    onAnswer: async answer => { received = answer; return { status: 'resolved', reviewPending: false }; },
  });
  card.render({
    reviewId: 'rev-reopen',
    title: 'Reopened Plan',
    content: 'Implement feature X',
    reopened: true,
    options: [
      { id: 'execute', label: 'Yes, implement it', enabled: true },
      { id: 'refine', label: 'Request changes', enabled: true },
    ],
  });
  assert.equal(byId['plan-review-card'].hidden, false);
  assert.match(byId['plan-review-status'].textContent, /reconnect and continue/i);
  const buttons = byId['plan-review-options'].children;
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].disabled, false);
  buttons[0].click();
  await new Promise(setImmediate);
  assert.deepEqual({ ...received }, { reviewId: 'rev-reopen', choice: 'execute', reopened: true });
  assert.equal(byId['plan-review-card'].hidden, true);
});

test('listSessionArchives scans packed-sessions tar archives and extracts title, cwd, and id', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-archives-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsRoot = path.join(root, 'sessions');
  const batchDir = path.join(root, 'archive', 'packed-sessions', 'chats-2026-04-12');
  const srcDir = path.join(root, 'src');
  fs.mkdirSync(sessionsRoot, { recursive: true });
  fs.mkdirSync(batchDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });

  fs.writeFileSync(path.join(srcDir, 'manifest.json'), JSON.stringify({
    version: 1,
    id: 'chat-archived-1',
    cwd: '/tmp/sample-workspace',
    omp: '19.4.7',
  }));
  fs.writeFileSync(path.join(srcDir, 'session.jsonl'), [
    JSON.stringify({ type: 'session', version: 3, id: 'chat-archived-1', title: 'Archived Plan Chat', timestamp: '2026-04-12T10:00:00.000Z' }),
    JSON.stringify({ type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'Hello archived world' } }),
  ].join('\n') + '\n');

  const tarPath = path.join(batchDir, 'chat-archived-1.tar');
  execFileSync('tar', ['-cf', tarPath, '-C', srcDir, 'manifest.json', 'session.jsonl']);

  const listed = await listSessionArchives({
    snapshot: { scope: { root: sessionsRoot, flat: false } },
    isCurrent: () => true,
  });
  assert.equal(listed.status, 'ready');
  assert.equal(listed.archives.length, 1);
  assert.equal(listed.archives[0].id, 'chat-archived-1');
  assert.equal(listed.archives[0].cwd, '/tmp/sample-workspace');
  assert.equal(listed.archives[0].title, 'Archived Plan Chat');
  assert.equal(listed.archives[0].archivePath, tarPath);
});
