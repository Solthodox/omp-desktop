'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createWorkspaceBrowserHost } = require('./browser-host.cjs');

const key = 'workspace-one';
const granted = () => true;
const direct = { current: granted };
const delegated = { assistant: true, current: granted };
const url = 'https://example.test/read?token=never-share#private';

function fixture() {
  const surfaces = [];
  const host = createWorkspaceBrowserHost({
    window: {}, surfaceFactory({ background, onState, onHumanInput }) {
      let at = '', rev = 0;
      const surface = {
        background, human: onHumanInput, disposed: false,
        async navigate(to) {
          at = to;
          rev++;
          onState({ url: at, loading: false });
          return { status: 'ready' };
        },
        manualInspectionTarget: () => at ? { url: at, revision: rev } : null,
        async inspectManualPage() { return { title: 'Private test', ariaTree: 'Local marker' }; },
        async snapshot() { return { title: 'Guest marker' }; },
        async animateCursor() {}, clearCursor() {}, setAgentDriving() {}, setDotControlling(active) { this.restricted = active; },
        dispose() { this.disposed = true; },
      };
      surfaces.push(surface);
      return surface;
    },
  });
  const snap = (options = delegated) => host.runAgentAction(key, { action: 'snapshot' }, false, options);
  const dot = (action, options = direct) => host.runManualBrowserAction(key, action, options);
  return { host, surfaces, snap, dot };
}

test('Dot remains present while thinking, but does not lock reads; native reader uses that exact document', async t => {
  const f = fixture(); t.after(() => f.host.shutdown());
  const { browserInstance } = await f.dot({ action: 'navigate', url });
  await new Promise(r => setTimeout(r, 1300)); // beyond old idle tail
  assert.deepEqual(f.host.getManualBrowserPresence(key, browserInstance),
    { dotPresent: true, dotBusy: false, agentActive: false, hostname: 'example.test' });
  assert.equal(f.host.getManualBrowserPresence(key,'another-instance'),null);
  const shared = await f.snap();
  assert.deepEqual(shared, { title: 'Private test', ariaTree: 'Local marker', source: 'manual', readOnly: true, origin: 'https://example.test' });
  assert.equal(f.surfaces.length, 1); // live embedded guest reused, no reload/duplicate
  assert.equal(f.host.getManualBrowserPresence(key, browserInstance).dotPresent, false);
  // An explicitly requested detached guest never falls back to a person's tab.
  await assert.rejects(f.host.runAssistantBrowserAction(key, { action:'snapshot' }), /No page is open/);
  assert.equal(f.surfaces.length, 1);
});

test('no empty guest or hanging first snapshot; human takeover, revoke, and release clear the binding', async t => {
  const f = fixture(); t.after(() => f.host.shutdown());
  await assert.rejects(f.snap(), /No page is open/);
  assert.equal(f.surfaces.length, 0);
  const { browserInstance } = await f.dot({ action: 'navigate', url });
  f.surfaces[0].human();
  await assert.rejects(f.snap(), /No page is open/);
  assert.equal(f.host.getManualBrowserPresence(key,browserInstance).hostname, '');
  assert.equal((await f.dot({ action: 'snapshot' })).browserInstance, browserInstance);
  f.host.cancelManualBrowserAction(key, 'stale');
  assert.equal(f.host.getManualBrowserPresence(key,browserInstance).dotPresent, true);
  f.host.dropAllAssistantBrowsers();
  await assert.rejects(f.snap(), /No page is open/);
  await f.dot({ action:'snapshot' });
  f.host.cancelManualBrowserAction(key,browserInstance);
  await assert.rejects(f.snap(), /No page is open/);
});

test('no result or cross-tab retry if grant ends or document changes during a delegated read', async t => {
  const f = fixture(); t.after(() => f.host.shutdown());
  await f.dot({ action:'navigate',url });
  let finish, current = true;
  f.surfaces[0].inspectManualPage = () => new Promise(resolve => { finish = resolve; });
  const read = f.snap({ ...delegated, current: () => current });
  assert.equal((await f.dot({ action: 'snapshot' })).status, 'busy');
  current = false;
  finish({ ariaTree: 'Must not leave' });
  await assert.rejects(read, /changed/);
  const later = f.snap();
  await f.surfaces[0].navigate('https://other.test');
  finish({ ariaTree: 'Wrong page' });
  await assert.rejects(later, /changed/);
});

test('explicit isolated guest stays distinct when both guests are live', async t => {
  const f = fixture(); t.after(() => f.host.shutdown());
  await f.dot({ action:'navigate',url });
  await f.host.runAssistantBrowserAction(key,{ action:'navigate',url:'https://separate.test' });
  assert.equal((await f.snap()).title, 'Guest marker');
  assert.deepEqual(f.surfaces.map(s => !!s.background), [false,true]);
});

test('cancelled manual flight cannot clear or steal a newer actor; raw work is drained before reuse', async t => {
  const f = fixture(); t.after(() => f.host.shutdown());
  const { browserInstance } = await f.dot({action:'navigate',url});
  const surface = f.surfaces[0];
  let finish;
  surface.inspectManualPage = () => new Promise(resolve => { finish = resolve; });
  const controller = new AbortController();
  const pending = f.dot({action:'snapshot'},{current:granted,signal:controller.signal});
  await new Promise(resolve => setImmediate(resolve));
  f.host.cancelManualBrowserAction(key,browserInstance);
  controller.abort();
  assert.equal((await pending).status, 'stale');
  assert.equal(surface.restricted, true);
  assert.equal((await f.dot({action:'snapshot'})).status, 'busy');
  finish({ariaTree:'Old result'});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.host.getManualBrowserPresence(key,browserInstance).dotPresent, false);
  assert.equal(surface.restricted, false);
  surface.inspectManualPage = async () => ({ariaTree:'Fresh'});
  assert.equal((await f.dot({action:'snapshot'})).ariaTree, 'Fresh');
});

test('verified provisional materialization keeps exact idle page; destination collision does not move it', async t => {
  const f = fixture(); t.after(() => f.host.shutdown());
  const before = 'provisional:fixture';
  const saved = 'saved-fixture';
  const { browserInstance } = await f.host.runManualBrowserAction(before, {action: 'navigate', url}, direct);
  assert.deepEqual(f.host.migrate(before, saved), {instance: browserInstance});
  assert.equal(f.host.hasLiveBrowser(before, browserInstance), false);
  assert.equal(f.host.getManualBrowserPresence(saved, browserInstance).dotPresent, true);
  assert.equal((await f.host.runAgentAction(saved, {action: 'snapshot'}, false, delegated)).ariaTree, 'Local marker');
  await f.dot({action: 'navigate', url});
  assert.equal(f.host.migrate(saved, key), undefined);
  assert.equal(f.host.hasLiveBrowser(saved, browserInstance), true);
});
