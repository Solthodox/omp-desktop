'use strict';

// Host-boundary unit tests with synthetic plugin modules and JS streams. No real
// helper, display, profile, consent dialog or user input is involved.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { test } = require('node:test');
const { createComputerUseHost, MAX_REQUEST_BYTES } = require('./host.cjs');

const SID = 'unit-session';
const ready = { type: 'ready', version: 1, sessionId: SID, mode: 'rpc' };
const begin = { type: 'begin', sessionId: SID, epoch: 1, mode: 'rpc' };
const action = id => ({ type: 'call', id, epoch: 1, sessionId: SID, action: 'fixture_observe', params: {} });
const ok = () => ({ status: 'ready', server: { version: 'fixture' }, readiness: { observation: true }, limitations: ['fixture only'] });
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

function createFakeController({ createBackend, guard, confirm, status }) {
  let turn, client;
  async function release() {
    turn = null;
    const current = client;
    client = null;
    if (current) await current.close();
    status({ state: 'stopped' });
    return { status: 'stopped' };
  }
  return {
    beginTurn(nextTurn) { turn = nextTurn; status({ state: 'ready' }); },
    async execute(req) {
      const current = turn;
      if (!current || current.epoch !== req.epoch || current.sessionId !== req.sessionId ||
          req.action !== 'fixture_observe' || !guard(current) ||
          !(await confirm({ kind: 'synthetic observation' }, { turn: current })) || current !== turn) {
        return { content: [{ type: 'text', text: 'fixture denied' }], isError: true };
      }
      if (!client) client = createBackend({});
      status({ state: 'observing', actionLabel: 'unit fixture' });
      return client.call();
    },
    stop: release,
    release,
    close: release,
    endTurn: release,
    cancel: () => false,
  };
}

async function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-host-unit-'));
  fs.writeFileSync(path.join(dir, 'controller.mjs'), `export function createTurnController(options) {\n  return (${createFakeController.toString()})(options);\n}\n`);
  fs.writeFileSync(path.join(dir, 'backend.mjs'), [
    'export const resolveHelper = () => ({ ok: true, source: "fixture", path: "/fixture/never-executed" });',
    'export const sanitizeMessage = () => "fake diagnostic";',
    'export function probeBackend() { throw new Error("un-injected probe"); }',
    'export function createBackend() { throw new Error("un-injected backend"); }',
  ].join('\n'));
  const count = { probe: 0, create: 0, call: 0, close: 0 };
  const probe = async () => {
    count.probe += 1;
    return overrides.probe ? overrides.probe() : ok();
  };
  const host = createComputerUseHost({
    env: {}, platform: 'linux', pluginDir: dir,
    probeBackend: probe, probeBackendImpl: probe,
    createBackendImpl: () => {
      count.create += 1;
      return {
        call: async () => {
          count.call += 1;
          if (overrides.call) return overrides.call();
          return { content: [{ type: 'text', text: 'fixture only' }] };
        },
        close: async () => { count.close += 1; },
      };
    },
  });
  t.after(async () => {
    try { await host.shutdown(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  return { host, count };
}

function connection(host, opts = {}) {
  const child = new EventEmitter();
  const input = new PassThrough();
  const output = new PassThrough();
  child.stdio = [null, null, null, null, null, output, input]; // host writes fd5, reads fd6
  const frames = [];
  const events = [];
  const replies = new EventEmitter();
  let remainder = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    remainder += chunk;
    let newline;
    while ((newline = remainder.indexOf('\n')) >= 0) {
      const msg = JSON.parse(remainder.slice(0, newline));
      remainder = remainder.slice(newline + 1);
      frames.push(msg);
      replies.emit(msg.id, msg);
    }
  });
  const writer = host.openWriter({
    isCurrent: sessionId => sessionId === SID,
    confirm: async () => false,
    publish: event => events.push(event),
    ...opts,
  });
  writer.attach(child);
  return {
    writer, child, input, output, frames, events,
    send: frame => input.write(`${JSON.stringify(frame)}\n`),
    result: id => once(replies, id).then(([msg]) => msg),
  };
}

test('parallel host suites use synthetic modules only', () => {
  assert.equal(createFakeController.toString().includes('fixture'), true);
});

test('writer needs a complete ready frame before instrumenting', async t => {
  const { host, count } = await setup(t);
  assert.equal((await host.setEnabled(true)).enabled, true);
  const c = connection(host);
  assert.equal(c.writer.status().instrumented, false);
  const raw = JSON.stringify(ready);
  c.input.write(raw.slice(0, 7));
  c.input.write(raw.slice(7));
  assert.equal(c.writer.status().instrumented, false);
  c.input.write('\n');
  assert.equal(c.writer.status().instrumented, true);
  assert.equal(c.events.at(-1).state, 'ready');
  assert.equal(count.create, 0);
});

test('disabled writer stays refused after host re-enable', async t => {
  const { host, count } = await setup(t);
  await host.setEnabled(true);
  const c = connection(host);
  c.send(ready);
  await host.setEnabled(false);
  await host.setEnabled(true);
  const got = c.result('after-off');
  c.send(action('after-off'));
  assert.equal((await got).result.isError, true);
  assert.equal(c.writer.status().instrumented, false);
  assert.equal(count.call, 0);
});

test('bad frames disable only the affected writer without creating a backend', async t => {
  const { host, count } = await setup(t);
  await host.setEnabled(true);
  for (const raw of ['bad JSON\n', '{"type":"other"}\n', `${'x'.repeat(MAX_REQUEST_BYTES + 1)}\n`]) {
    const c = connection(host);
    c.input.write(raw);
    await nextTurn();
    assert.equal(c.writer.status().state, 'unavailable');
    const got = c.result('after-error');
    c.send(action('after-error'));
    assert.equal((await got).result.isError, true);
    await c.writer.close();
  }
  assert.equal(count.create, 0);
});

test('stop targets only the current active generation and release/close are idempotent', async t => {
  const { host, count } = await setup(t);
  await host.setEnabled(true);
  const c = connection(host, { confirm: async () => true });
  c.send(ready);
  const old = c.writer.status().generation;
  c.send(begin);
  const got = c.result('observe');
  c.send(action('observe'));
  assert.equal((await got).result.isError, undefined);
  const active = c.writer.status();
  assert.equal(active.state, 'observing');
  assert.equal((await host.stop(old)).status, 'stale');
  assert.equal(count.close, 0);
  assert.equal((await host.stop(active.generation)).status, 'stopped');
  assert.equal((await host.stop(active.generation)).status, 'stale');
  assert.equal(count.close, 1);
  await host.releaseAll();
  await c.writer.close();
  await c.writer.close();
  assert.equal(count.close, 1);
});

test('releaseAll releases a live backend even without Stop', async t => {
  const { host, count } = await setup(t);
  await host.setEnabled(true);
  const c = connection(host, { confirm: async () => true });
  c.send(ready);
  c.send(begin);
  const got = c.result('one');
  c.send(action('one'));
  await got;
  await host.releaseAll();
  assert.equal(c.writer.status().state, 'stopped');
  assert.equal(count.close, 1);
});

test('host rechecks session identity after delayed confirmation', async t => {
  const { host, count } = await setup(t);
  await host.setEnabled(true);
  let current = SID;
  const asked = deferred();
  const answer = deferred();
  const c = connection(host, {
    isCurrent: sessionId => sessionId === current,
    confirm: () => { asked.resolve(); return answer.promise; },
  });
  c.send(ready);
  c.send(begin);
  const got = c.result('wait');
  c.send(action('wait'));
  await asked.promise;
  current = 'replacement-session';
  answer.resolve(true);
  assert.equal((await got).result.isError, true);
  assert.equal(count.create, 0);
});

test('status is passive and busy check reuses diagnostics without probing coverage', async t => {
  const inputs = [ok(), { status: 'busy' }];
  const { host, count } = await setup(t, { probe: () => inputs.shift() });
  assert.equal((await host.status()).state, 'off');
  assert.equal(count.probe, 0);
  assert.equal((await host.check()).status, 'ready');
  const snapshot = await host.status();
  assert.deepEqual(snapshot.readiness, ok().readiness);
  assert.equal(snapshot.helper.version, 'fixture');
  assert.equal(count.probe, 1);
  const busy = await host.check();
  assert.equal(busy.busy, true);
  assert.deepEqual(busy.limitations, ok().limitations);
  assert.equal(count.probe, 2);
  assert.equal(count.create, 0);
  assert.equal(host.enabled, false);
});

test('a newer disable wins over a late successful enable probe', async t => {
  const started = deferred();
  const finished = deferred();
  const { host } = await setup(t, { probe: () => { started.resolve(); return finished.promise; } });
  const enabling = host.setEnabled(true);
  await started.promise;
  await host.setEnabled(false);
  finished.resolve(ok());
  await enabling;
  assert.equal(host.enabled, false);
});

test('persisted enable restores without probing and never pre-grants session consent', async t => {
  const { host, count } = await setup(t);
  assert.equal(host.restorePersistedEnabled(false), false);
  assert.equal(count.probe, 0);
  assert.equal(host.restorePersistedEnabled(true), true);
  assert.equal(host.enabled, true);
  assert.equal(count.probe, 0);
  const status = await host.status();
  assert.equal(status.state, 'ready');
  assert.equal(status.enabled, true);
  const c = connection(host, { confirm: async () => false });
  c.send(ready);
  c.send(begin);
  const got = c.result('after-restore');
  c.send(action('after-restore'));
  assert.equal((await got).result.isError, true);
});

test('failed writer never sends a second terminal reply for a pending call', async t => {
  const started = deferred();
  const finished = deferred();
  const { host } = await setup(t, { call: () => { started.resolve(); return finished.promise; } });
  await host.setEnabled(true);
  const c = connection(host, { confirm: async () => true });
  c.send(ready);
  c.send(begin);
  c.send(action('pending'));
  await started.promise;
  const refused = c.result('pending');
  c.input.write('not-json\n');
  assert.equal((await refused).result.isError, true);
  finished.resolve({ content: [{ type: 'text', text: 'obsolete synthetic result' }] });
  await nextTurn();
  await nextTurn();
  assert.equal(c.frames.filter(frame => frame.id === 'pending').length, 1);
});

test('actual controller refuses an observation when confirmation is declined', async t => {
  let confirms = 0;
  let calls = 0;
  const host = createComputerUseHost({
    platform: 'linux', env: { OMP_COMPUTER_USE_LINUX_BIN: '/unit-never-execute/helper' },
    probeBackend: async () => ok(), probeBackendImpl: async () => ok(),
    createBackendImpl: () => ({
      capabilities: { tools: ['list_windows'], fields: { list_windows: [] } },
      call: async () => { calls += 1; return { ok: true, value: { windows: [] } }; },
      close: async () => {},
    }),
  });
  t.after(() => host.shutdown());
  await host.setEnabled(true);
  const c = connection(host, { confirm: async () => { confirms += 1; return false; } });
  c.send(ready);
  c.send(begin);
  const got = c.result('denied');
  c.send({ ...action('denied'), action: 'list_windows', params: { action: 'list_windows' } });
  const reply = await got;
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /declined/i);
  assert.equal(confirms, 1);
  assert.equal(calls, 0);
});

test('persistent always permission skips prompts, survives stop and releaseAll, and clears on session or disable', async t => {
  let probes = 0;
  let confirms = 0;
  let calls = 0;
  const host = createComputerUseHost({
    platform: 'linux', env: { OMP_COMPUTER_USE_LINUX_BIN: '/unit-never-execute/helper' },
    probeBackend: async () => { probes += 1; return ok(); },
    probeBackendImpl: async () => { probes += 1; return ok(); },
    createBackendImpl: () => ({
      capabilities: { tools: ['list_windows'], fields: { list_windows: [] } },
      call: async () => { calls += 1; return { ok: true, value: { windows: [] } }; },
      close: async () => {},
    }),
  });
  t.after(() => host.shutdown());
  assert.equal(host.restorePersistedEnabled(true, 'always'), true);
  assert.equal(probes, 0);
  const st0 = await host.status();
  assert.equal(st0.permission, 'always');
  assert.equal(st0.permissionGranted, true);

  const c = connection(host, { confirm: async () => { confirms += 1; return false; } });
  c.send(ready);
  c.send(begin);
  const r1 = c.result('call-1');
  c.send({ ...action('call-1'), action: 'list_windows', params: { action: 'list_windows' } });
  assert.equal((await r1).result.isError, undefined);
  assert.equal(confirms, 0);
  assert.equal(calls, 1);

  await host.releaseAll();
  const st1 = await host.status();
  assert.equal(st1.permission, 'always');
  assert.equal(st1.permissionGranted, true);

  await host.setPermission('session');
  const st2 = await host.status();
  assert.equal(st2.permission, 'session');
  assert.equal(st2.permissionGranted, false);

  c.send({ ...begin, epoch: 2 });
  const r2 = c.result('call-2');
  c.send({ ...action('call-2'), epoch: 2, action: 'list_windows', params: { action: 'list_windows' } });
  assert.equal((await r2).result.isError, true);
  assert.equal(confirms, 1);

  await host.setPermission('always');
  assert.equal((await host.status()).permissionGranted, true);
  await host.setEnabled(false);
  const st3 = await host.status();
  assert.equal(st3.enabled, false);
  assert.equal(st3.permission, 'session');
  assert.equal(st3.permissionGranted, false);
});
