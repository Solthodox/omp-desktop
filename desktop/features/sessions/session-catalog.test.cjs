const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { SessionCatalog } = require('./session-catalog.cjs');
const { newSessionDirectory } = require('./catalog/omp-metadata.cjs');
const { probe } = require('../installation/discovery.cjs');
const { RpcConnection } = require('../chat/rpc-connection.cjs');
const { createServer } = require('../../../scripts/local-text-provider.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const fixture = path.resolve(__dirname, '../../../scripts/make_session_fixture.py');
const inherited = { mode: 'inherited' }, qa = { mode: 'named', name: 'qa' };
const stamp = '2026-01-01T00:00:00.000Z';
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp catalog '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
function scope(root) {
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return { cwd: root, profile: inherited, version: '19.4.5', env: {
    HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), PATH: '/usr/bin:/bin',
    XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'),
    TMPDIR: tmp, PI_TEST_RUNTIME: '1', CI: 'true',
  } };
}
function journal(directory, cwd, title, { header = {}, id = randomUUID(), name = `${id}.jsonl`, slot } = {}) {
  fs.mkdirSync(directory, { recursive: true });
  const records = [{ type: 'session', version: 3, id, cwd, timestamp: stamp, ...header },
    { type: 'message', id: 'effec701', parentId: null, timestamp: stamp,
      message: { role: 'user', content: [{ type: 'text', text: title }], timestamp: Date.parse(stamp) } }];
  if (slot) records.unshift({ ...slot, pad: ' '.repeat(255 - Buffer.byteLength(JSON.stringify(slot))) });
  const file = path.join(directory, name);
  fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return { id, file };
}
async function rows(catalog, options) {
  const page = await catalog.list(options);
  assert.equal(page.status, 'ready', JSON.stringify(page));
  return page.sessions;
}
// Watch each real directory (never follow symlinks), including the parent of every
// existing journal, so an ephemeral .bak/lock/create-unlink is observable too.
async function passive(root, operation) {
  const events = [], watchers = [];
  function inventory(dir, watch) {
    if (watch) watchers.push(fs.watch(dir, (event, file) => events.push([dir, event, file])));
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name)).map(e => {
      const file = path.join(dir, e.name);
      const value = e.isDirectory() ? inventory(file, watch) : e.isSymbolicLink() ? fs.readlinkSync(file) :
        e.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'special';
      return [e.name, value];
    });
  }
  try {
    const before = inventory(root, true);
    const result = await operation();
    await delay(25); // give the inotify queue a turn before removing the watches
    assert.deepEqual(inventory(root, false), before);
    assert.deepEqual(events, []);
    return result;
  } finally { for (const w of watchers) w.close(); }
}

test('pinned corpus matches exact executable export on copies, without touching either project',
  { skip: !omp }, async t => {
    assert.ok(path.isAbsolute(omp));
    const root = path.join(scratch(t), 'corpus');
    execFileSync('python3', ['-B', fixture, root, '--omp', omp], { timeout: 120000 });
    const found = await probe(omp);
    assert.equal(found.status, 'ready');
    const options = { ...scope(root), version: found.version };
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
    const project = ({ id, title, cwd }) => ({ id, title, cwd });
    const byId = (a,b) => a.id.localeCompare(b.id);
    const actual = await passive(root, () => rows(new SessionCatalog(), options));
    assert.deepEqual(actual.map(project).sort(byId), manifest.sessions.map(project).sort(byId));
  });

test('navigator omits the configured temporary root, not projects below or beside it', async t => {
  const root = scratch(t), opts = scope(root), tmp = opts.env.TMPDIR;
  const catalog = new SessionCatalog(), bucket = path.join(root, 'journals');
  const alias = path.join(root, 'temp-alias');
  fs.symlinkSync(tmp, alias);
  journal(bucket, tmp, 'internal');
  journal(bucket, alias, 'alias');
  const project = journal(bucket, path.join(tmp, 'worktree'), 'nested project');
  const neighbor = journal(bucket, tmp + '-project', 'similar name');
  opts.env.TMPDIR = alias + '/';
  const listed = await passive(root, () => rows(catalog, { ...opts, sessionDir: bucket }));
  assert.deepEqual(listed.map(r => r.id).sort(), [project.id, neighbor.id].sort());
});

test('flat scope, legacy buckets and file boundaries; malformed, foreign, backup and linked journals stay hidden', async t => {
  const root = scratch(t), opts = scope(root), catalog = new SessionCatalog();
  const base = path.join(opts.env.HOME, '.omp/agent/sessions');
  const old = path.join(base, 'obsolete-#ff01');
  const first = journal(old, root, 'header-first');
  const other = journal(old, root, 'duplicate', { id: first.id, name: 'duplicate.jsonl' });
  journal(old, root, 'cleared title fallback', { slot: { type: 'title', v: 1, title: '', updatedAt: stamp, pad: '' } });
  journal(old, undefined, 'unknown project');
  journal(old, root, 'foreign client', { header: { origin: 'chrome' } });
  fs.copyFileSync(other.file, path.join(old, 'orphan.jsonl.bak'));
  fs.writeFileSync(path.join(old, 'corrupt.jsonl'), '{broken\n');
  fs.writeFileSync(path.join(old, 'unrecognized.jsonl'), '{"type":"message","id":"not-a-header"}\n');
  journal(path.join(old, 'artifacts'), root, 'nested');
  const flat = path.join(root, 'flat');
  const outside = journal(flat, root, 'flat only');
  fs.symlinkSync(flat, path.join(base, 'bucket-link'));
  fs.symlinkSync(outside.file, path.join(old, 'file-link.jsonl'));
  await passive(root, async () => {
    const listed = await rows(catalog, opts);
    assert.deepEqual(listed.map(s => s.title).sort(), ['cleared title fallback', 'duplicate', 'header-first', 'unknown project']);
    const dup = listed.filter(s => s.id === first.id);
    assert.equal(dup.length, 2);
    assert.notEqual(dup[0].handle, dup[1].handle);
    assert.equal(listed.find(s => s.title === 'unknown project').cwd, null);
    for (const row of listed.filter(s => s.id === first.id || s.title === 'unknown project')) {
      assert.equal((await catalog.resolve(row.handle)).status, 'unavailable');
    }
    for (const flatOpts of [{ ...opts, sessionDir: 'flat' },
      { ...opts, env: { ...opts.env, PI_CODING_AGENT_SESSION_DIR: 'flat' } }]) {
      assert.deepEqual((await rows(catalog, flatOpts)).map(s => s.id), [outside.id]);
    }
  });
});

test('profile precedence, XDG initialization and agent overrides stay scoped', async t => {
  const root = scratch(t), opts = scope(root), catalog = new SessionCatalog();
  const { HOME: home, XDG_DATA_HOME: data } = opts.env;
  const add = (dir, text) => journal(path.join(dir, 'sessions/legacy'), root, text);
  add(path.join(data, 'omp'), 'xdg-default');
  add(path.join(data, 'omp/profiles/qa'), 'xdg-qa');
  add(path.join(home, '.custom/profiles/qa/agent'), 'negative-profile-sentinel');
  add(path.join(home, '.custom/profiles/local/agent'), 'non-xdg');
  add(path.join(root, 'override'), 'override');
  const env = { ...opts.env, PI_CONFIG_DIR: '.custom', PI_PROFILE: 'local' };
  await passive(root, async () => {
    for (const [profile, extra, expected] of [
      [inherited, {}, 'non-xdg'], [inherited, { OMP_PROFILE: 'qa' }, 'xdg-qa'],
      [inherited, { OMP_PROFILE: '' }, 'xdg-default'], [inherited, { OMP_PROFILE: 'default' }, 'xdg-default'],
      [{ mode: 'default' }, { OMP_PROFILE: 'qa' }, 'xdg-default'],
      [qa, { PI_CODING_AGENT_DIR: 'override' }, 'xdg-qa'],
      [{ mode: 'default' }, { PI_CODING_AGENT_DIR: 'override' }, 'override'],
    ]) assert.deepEqual((await rows(catalog, { ...opts, profile, env: { ...env, ...extra } })).map(s => s.title), [expected]);
    assert.deepEqual(await rows(catalog, { ...opts, profile: { mode: 'named', name: 'absent' } }), []);
    for (const name of ['../other', 'COM1']) assert.notEqual((await catalog.list({ ...opts, profile: { mode: 'named', name } })).status, 'ready');
    assert.equal((await catalog.list({ ...opts, version: '200.0.0' })).status, 'ready');
    assert.notEqual((await catalog.list({ ...opts, version: '19.4.3' })).status, 'ready');
  });
  fs.writeFileSync(path.join(root, 'not-dir'), '');
  assert.notEqual((await catalog.list({ ...opts, sessionDir: 'not-dir' })).status, 'ready');
  if (process.getuid?.() !== 0) {
    const denied = path.join(data, 'omp/profiles/qa');
    fs.chmodSync(denied, 0);
    try { assert.notEqual((await catalog.list({ ...opts, profile: qa })).status, 'ready'); }
    finally { fs.chmodSync(denied, 0o700); }
  }
});

test('unknown journal and title-slot schemas are unavailable, not an empty or partial success', async t => {
  const root = scratch(t), opts = scope(root);
  for (const [sessionDir, record] of [['future-header', { header: { version: 77 } }],
    ['future-slot', { slot: { type: 'title', v: 77, title: 'future', updatedAt: stamp, pad: '' } }]]) {
    journal(path.join(root, sessionDir), root, 'known');
    journal(path.join(root, sessionDir), root, 'unknown', record);
    const result = await new SessionCatalog().list({ ...opts, sessionDir });
    assert.equal(result.status, 'unavailable');
  }
});

test('19.4.7 synthetic v3 journals with title slots list and resolve in the computed bucket', async t => {
  const root = scratch(t), opts = { ...scope(root), version: '19.4.7' }, catalog = new SessionCatalog();
  const destination = await newSessionDirectory(opts);
  const seeded = journal(destination.directory, root, 'fallback title', {
    slot: { type: 'title', v: 1, title: 'saved title', updatedAt: stamp, pad: '' },
  });
  await passive(root, async () => {
    const listed = await rows(catalog, opts);
    assert.deepEqual(listed.map(({ id, title }) => [id, title]), [[seeded.id, 'saved title']]);
    const preview = await catalog.preview(listed[0].handle);
    assert.equal(preview.status, 'ready', preview.message);
    assert.equal(preview.history[0].text, 'fallback title');
    assert.equal((await catalog.resolve(listed[0].handle)).status, 'ready');
  });
  assert.equal(destination.directory, path.join(opts.env.HOME, '.omp', 'agent', 'sessions',
    `--${root.slice(1).replaceAll('/', '-').replaceAll(':', '-')}--`));
  assert.equal((await new SessionCatalog().list({ ...opts, version: '19.4.8' })).status, 'ready');
  assert.equal((await new SessionCatalog().list({ ...opts, version: '20.0.0' })).status, 'ready');
  assert.notEqual((await new SessionCatalog().list({ ...opts, version: '19.4.3' })).status, 'ready');
});

test('installed OMP 19.4.7 lists two disposable sessions read-only and creates a writer in its verified bucket',
  { skip: !omp, timeout: 60000 }, async t => {
    const f = await createResumeFixture(omp);
    t.after(() => f.close());
    if (f.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
    const firstCwd = f.project('first'), secondCwd = f.project('second');
    const first = await f.seedChat(firstCwd, { text: 'first disposable conversation', title: 'First 19.4.7' });
    const second = await f.seedChat(secondCwd, { text: 'second disposable conversation', title: 'Second 19.4.7' });
    const options = { cwd: firstCwd, profile: f.profile, version: f.version, env: f.env };
    const destination = await newSessionDirectory(options);
    const catalog = new SessionCatalog();
    await passive(f.agent, async () => {
      const listed = await rows(catalog, options);
      assert.deepEqual(new Set(listed.map(row => row.id)), new Set([first.id, second.id]));
      const firstRow = listed.find(row => row.id === first.id);
      assert.equal(firstRow.title, 'First 19.4.7');
      const preview = await catalog.preview(firstRow.handle);
      assert.equal(preview.status, 'ready', preview.message);
      assert.ok(preview.history.some(message => message.text === 'first disposable conversation'));
      assert.deepEqual(await f.lease(firstCwd, first.id), { held: [], unknown: [] });
    });
    const writer = await f.cliWriter(firstCwd, undefined, 'qa');
    try {
      const state = await writer.command('get_state');
      assert.equal(path.dirname(state.sessionFile), destination.directory);
    } finally { await writer.close(); }
  });


test('refresh cannot silently rebind a selected handle to a replacement with the same ID/path', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' };
  const dir = path.join(root, 'flat'), catalog = new SessionCatalog();
  const original = journal(dir, root, 'original');
  const [row] = await rows(catalog, opts);
  assert.equal((await catalog.resolve(row.handle)).status, 'ready');
  // Keep the former inode alive until after creation to rule out inode reuse.
  fs.renameSync(original.file, `${original.file}.bak`);
  journal(dir, root, 'different conversation', { id: original.id });
  const [replacement] = await rows(catalog, opts);
  assert.notEqual(replacement.handle, row.handle);
  assert.equal((await catalog.resolve(row.handle)).status, 'unavailable');
  assert.equal(replacement.title, 'different conversation');
  catalog.clear();
  assert.equal((await catalog.resolve(replacement.handle)).status, 'unavailable');
});

test('overlapping same-scope catalog refreshes reuse only freshly reverified journal handles', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' };
  const dir = path.join(root, 'flat'), catalog = new SessionCatalog();
  const original = journal(dir, root, 'original');
  const [row] = await rows(catalog, opts);
  const first = catalog.list(opts), latest = catalog.list(opts);
  assert.equal((await catalog.resolve(row.handle)).status, 'unavailable', 'no current catalog during refresh');
  assert.equal((await first).status, 'unavailable');
  const after = await latest;
  assert.equal(after.status, 'ready');
  assert.equal(after.sessions[0].handle, row.handle, 'same journal retained selected handle through overlap');
  assert.equal((await catalog.resolve(row.handle)).status, 'ready');

  // A replacement is never accepted, even when several refreshes overlap.
  fs.renameSync(original.file, original.file + '.bak');
  journal(dir, root, 'replacement', { id: original.id });
  const a = catalog.list(opts), b = catalog.list(opts);
  await a;
  const [replacement] = (await b).sessions;
  assert.notEqual(replacement.handle, row.handle);
  assert.equal((await catalog.resolve(row.handle)).status, 'unavailable');

  // Changing scope or explicitly clearing between refreshes must discard
  // reuse candidates, even if a later scan returns an old same-ID journal.
  const oldScope = catalog.list(opts);
  const otherScope = catalog.list({ ...opts, profile: { mode: 'default' } });
  const returnScope = catalog.list(opts);
  await Promise.all([oldScope, otherScope]);
  const [returned] = (await returnScope).sessions;
  assert.notEqual(returned.handle, replacement.handle);
  assert.equal((await catalog.resolve(replacement.handle)).status, 'unavailable');
  const pending = catalog.list(opts);
  catalog.clear();
  await pending;
  const [cleared] = await rows(catalog, opts);
  assert.notEqual(cleared.handle, returned.handle);
});

test('50-row stable snapshots, path tie-breaks and opaque scope-bound continuation', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' }, catalog = new SessionCatalog();
  const dir = path.join(root, 'flat'), expected = [];
  for (let i = 53; i >= 0; --i) {
    const name = String(i).padStart(2, '0');
    const item = journal(dir, root, name, { name: `${name}.jsonl` });
    // Newest timestamp first, then ascending full path on equal timestamps.
    const time = (i < 2 ? 1800000000 : 1700000000);
    fs.utimesSync(item.file, time, time);
    expected.unshift(item.id);
  }
  const first = await catalog.list(opts);
  assert.equal(first.status, 'ready');
  assert.equal(first.sessions.length, 50);
  assert.deepEqual(first.sessions.map(s => s.id), expected.slice(0,50));
  assert.ok(first.nextCursor);
  assert.equal(JSON.stringify(first).includes('.jsonl'), false);
  journal(dir, root, 'added between pages');
  const last = await catalog.list({ ...opts, cursor: first.nextCursor });
  assert.deepEqual(last.sessions.map(s => s.id), expected.slice(50));
  assert.ok(!last.nextCursor);
  const refresh = await catalog.list(opts);
  assert.notEqual((await catalog.list({ ...opts, cursor: first.nextCursor })).status, 'ready');
  for (const options of [{ ...opts, cwd: dir }, { ...opts, profile: qa }]) {
    assert.notEqual((await catalog.list({ ...options, cursor: refresh.nextCursor })).status, 'ready');
  }
  assert.notEqual((await new SessionCatalog().list({ ...opts, cursor: refresh.nextCursor })).status, 'ready');
  catalog.clear();
  assert.notEqual((await catalog.list({ ...opts, cursor: refresh.nextCursor })).status, 'ready');
});

test('actual CLI writer remains owner while passive metadata matches its journal and export',
  { skip: !omp, timeout: 60000 }, async t => {
    const root = scratch(t), opts = scope(root), project = path.join(root, 'project');
    fs.mkdirSync(project);
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const agent = writeModelFixture(root, server.address().port);
    const found = await probe(omp);
    assert.equal(found.status, 'ready');
    const connection = new RpcConnection(omp, { profile: qa, cwd: project, mode: 'text' }, { env: opts.env });
    try {
      const ready = await connection.start();
      const settled = new Promise(resolve => { connection.onTurn = event => {
        if (event.settled || event.kind === 'settled' || event.kind === 'error') resolve(event);
      }; });
      const greeting = 'Say the fixture greeting';
      assert.equal((await connection.prompt(greeting)).status, 'admitted');
      assert.equal((await settled).status, 'completed');
      const lease = () => JSON.parse(execFileSync(omp, ['--profile', 'qa', 'session', 'lease', '--json', '--', ready.sessionId],
        { cwd: project, env: opts.env, timeout: 10000 }));
      assert.deepEqual(lease(), { held: [ready.sessionId], unknown: [] });
      const actual = await passive(path.join(agent, 'sessions'), () => rows(new SessionCatalog(),
        { ...opts, version: found.version, cwd: project, profile: qa }));
      assert.deepEqual(lease(), { held: [ready.sessionId], unknown: [] });
      assert.equal(actual.length, 1);
      const copy = path.join(root, 'copy.jsonl'), out = path.join(root, 'journal.html');
      fs.copyFileSync(connection.sessionFile, copy);
      // Export under an independent home and lease namespace, never open the original.
      const isolated = scope(path.join(root, 'export'));
      fs.mkdirSync(isolated.env.HOME, { recursive: true });
      execFileSync(omp, ['--export', copy, out], { cwd: isolated.cwd, env: isolated.env, timeout: 15000 });
      const match = fs.readFileSync(out, 'utf8').match(/<script\b[^>]*\bid="session-data"[^>]*>([^<]*)<\/script>/);
      assert.ok(match);
      const { header } = JSON.parse(Buffer.from(match[1], 'base64'));
      assert.equal(header.id, ready.sessionId);
      assert.equal(header.cwd, project);
      assert.deepEqual([actual[0].id, actual[0].cwd, actual[0].title], [header.id, header.cwd, header.title || greeting]);
    } finally { await connection.stop(); await new Promise(resolve => server.close(resolve)); }
  });

test('saved search orders explicit titles, normalizes literal queries, and pages message reads by eight', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' }, dir = path.join(root, 'flat');
  const catalog = new SessionCatalog();
  for (let i = 0; i < 27; i++) {
    const title = i === 0 ? 'Needle' : i === 1 ? 'prefix   needle 01' : `prefix needle ${String(i).padStart(2, '0')}`;
    journal(dir, root, 'body has needle phrase', { slot: { type: 'title', v: 1, title, updatedAt: stamp, pad: '' } });
  }
  const rowsPage = await catalog.list(opts);
  assert.equal(rowsPage.sessions.length, 27);
  const first = await catalog.search({ query: '  NEEDLE   ' });
  assert.equal(first.status, 'ready');
  assert.equal(first.hits.length, 24);
  assert.equal(first.hits[0].row.title, 'Needle');
  assert.ok(first.nextCursor);
  assert.equal(first.hits.every(hit => hit.kind === 'title'), true);
  const restarted = await catalog.search({ query: 'needle' });
  assert.deepEqual(restarted.hits, first.hits);
  assert.equal((await catalog.search({ query: 'needle', cursor: first.nextCursor })).status, 'unavailable');
  const contains = await catalog.search({ query: 'needle', cursor: restarted.nextCursor });
  assert.equal(contains.hits.length, 3);
  assert.ok(contains.nextCursor);
  const bodies = await catalog.search({ query: 'needle', cursor: contains.nextCursor });
  assert.equal(bodies.hits.length, 8);
  assert.ok(bodies.nextCursor);
  const secondBodies = await catalog.search({ query: 'needle', cursor: bodies.nextCursor });
  assert.equal(secondBodies.hits.length, 8);
  assert.equal(secondBodies.hits.every(hit => hit.kind === 'message' && hit.entryId && hit.snippet.length <= 160), true);
  assert.ok(secondBodies.nextCursor);
  const thirdBodies = await catalog.search({ query: 'needle', cursor: secondBodies.nextCursor });
  assert.equal(thirdBodies.hits.length, 8);
  assert.ok(thirdBodies.nextCursor);
  const tail = await catalog.search({ query: 'needle', cursor: thirdBodies.nextCursor });
  assert.equal(tail.hits.length, 3);
  assert.equal(tail.hits.every(hit => hit.kind === 'message'), true);
  assert.equal(tail.nextCursor, undefined);
  assert.equal((await catalog.search({ query: 'needle', cursor: thirdBodies.nextCursor })).status, 'unavailable');
  const normalizedTitle = await catalog.search({ query: ' PREFIX needle 01 ' });
  assert.equal(normalizedTitle.hits[0].row.title, 'prefix   needle 01');
  assert.equal(normalizedTitle.hits[0].kind, 'title');
  const refreshed = await catalog.list(opts);
  assert.equal(refreshed.status, 'ready');
  assert.equal((await catalog.search({ query: 'needle', cursor: first.nextCursor })).status, 'unavailable');
  assert.deepEqual(await catalog.search({ query: '   ' }), { status: 'ready', hits: [], skipped: 0 });
});

test('saved search reads only visible text and counts ambiguous journals as skipped', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' }, dir = path.join(root, 'flat');
  const id = randomUUID(), duplicateId = randomUUID(), file = path.join(dir, `${id}.jsonl`);
  fs.mkdirSync(dir, { recursive: true });
  const records = [
    { type: 'session', version: 3, id, cwd: root, timestamp: stamp },
    { type: 'message', id: 'user-visible', parentId: null, message: { role: 'user', content: 'visible  literal !!! phrase' } },
    { type: 'message', id: 'assistant-visible', parentId: 'user-visible', activeLeafId: 'assistant-visible',
      message: { role: 'assistant', content: [{ type: 'text', text: 'answer includes visible literal !!! phrase' }, { type: 'thinking', thinking: 'hidden private phrase' }] } },
    { type: 'message', id: 'agent-private', parentId: null, activeLeafId: 'assistant-visible',
      message: { role: 'user', attribution: 'agent', content: 'agent prompt hidden phrase' } },
    { type: 'message', id: 'other-branch', parentId: null, activeLeafId: 'assistant-visible',
      message: { role: 'assistant', content: 'abandoned branch hidden phrase' } },
  ];
  fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join(String.fromCharCode(10)) + String.fromCharCode(10));
  journal(dir, root, 'duplicate id one', { id: duplicateId, name: 'duplicate-one.jsonl' });
  journal(dir, root, 'duplicate id two', { id: duplicateId, name: 'duplicate-two.jsonl' });
  journal(dir, root, 'ordinary', { slot: { type: 'title', v: 1, title: 'literal unrelated', updatedAt: stamp, pad: '' } });
  fs.writeFileSync(path.join(dir, 'invalid.jsonl'), '{invalid header}\n');
  const catalog = new SessionCatalog();
  await catalog.list(opts);
  const first = await catalog.search({ query: 'literal unrelated' });
  assert.equal(first.hits[0].kind, 'title');
  let cursor = first.nextCursor, skipped = first.skipped;
  while (cursor) {
    const page = await catalog.search({ query: 'literal unrelated', cursor });
    assert.equal(page.status, 'ready');
    skipped = page.skipped;
    cursor = page.nextCursor;
  }
  assert.equal(skipped, 3);
  async function hitsFor(query) {
    let page = await catalog.search({ query }), hits = [...page.hits];
    while (page.nextCursor) {
      page = await catalog.search({ query, cursor: page.nextCursor });
      hits.push(...page.hits);
    }
    return hits;
  }
  const found = await hitsFor('visible   literal !!!');
  assert.equal(found.length, 1);
  assert.equal(found[0].kind, 'message');
  assert.equal(found[0].entryId, 'assistant-visible');
  for (const privateQuery of ['hidden private phrase', 'agent prompt hidden', 'abandoned branch hidden']) {
    assert.deepEqual(await hitsFor(privateQuery), []);
  }
});

test('pins come from the effective config agent, not XDG data or the custom journal directory', async t => {
  const root = scratch(t), opts = scope(root), { env } = opts, catalog = new SessionCatalog();
  const xdg = path.join(env.XDG_DATA_HOME, 'omp/profiles/qa');
  const qaAgent = path.join(env.HOME, '.omp/profiles/qa/agent');
  const { id } = journal(path.join(xdg, 'sessions/bucket'), root, 'config pin');
  const decoy = journal(path.join(xdg, 'sessions/bucket'), root, 'data is not config').id;
  fs.writeFileSync(path.join(xdg, 'session-pins.json'), JSON.stringify([decoy]));
  const named = { ...opts, profile: qa };
  await passive(root, async () => {
    const missing = await catalog.list(named);
    assert.equal(missing.pinsAvailable, true);
    assert.equal(missing.sessions.some(row => row.pinned), false);
    assert.equal(fs.existsSync(qaAgent), false);
  });
  fs.mkdirSync(qaAgent, { recursive: true });
  const pinFile = path.join(qaAgent, 'session-pins.json');
  fs.writeFileSync(pinFile, JSON.stringify([id, 'unlisted-id']));
  await passive(root, async () => {
    const page = await catalog.list(named);
    assert.equal(page.pinsAvailable, true);
    assert.deepEqual(page.sessions.map(row => [row.id, row.pinned]), [[id, true], [decoy, false]]);
  });

  const flat = journal(path.join(root, 'flat'), root, 'flat pin');
  const override = path.join(root, 'override');
  const regular = journal(path.join(override, 'sessions/bucket'), root, 'overridden pin');
  fs.writeFileSync(path.join(override, 'session-pins.json'), JSON.stringify([flat.id, regular.id]));
  const overridden = { ...opts, profile: { mode: 'default' }, env: { ...env, PI_CODING_AGENT_DIR: 'override' } };
  for (const [selection, expected] of [[overridden, regular.id], [{ ...overridden, sessionDir: 'flat' }, flat.id]]) {
    const page = await catalog.list(selection);
    assert.equal(page.pinsAvailable, true);
    assert.deepEqual(page.sessions.map(row => [row.id, row.pinned]), [[expected, true]]);
  }

  const assertUnavailable = () => passive(root, async () => {
    const page = await catalog.list(named);
    assert.equal(page.status, 'ready');
    assert.equal(page.pinsAvailable, false);
    assert.deepEqual(new Set(page.sessions.map(row => row.id)), new Set([id, decoy]));
    assert.equal(page.sessions.some(row => row.pinned), false);
  });
  for (const invalid of ['not json', JSON.stringify([id, 42]), ' '.repeat(1024 * 1024 + 1)]) {
    fs.writeFileSync(pinFile, invalid);
    await assertUnavailable();
  }
  fs.writeFileSync(pinFile, JSON.stringify([id]));
  if (process.getuid() !== 0) {
    fs.chmodSync(pinFile, 0);
    try {
      const page = await catalog.list(named);
      assert.equal(page.pinsAvailable, false);
      assert.equal(page.sessions.length, 2);
    } finally { fs.chmodSync(pinFile, 0o600); }
  }
  const outside = path.join(root, 'other-pins.json');
  fs.renameSync(pinFile, outside);
  fs.linkSync(outside, pinFile);
  await assertUnavailable();
  fs.unlinkSync(pinFile);
  fs.symlinkSync(outside, pinFile);
  await assertUnavailable();
});

test('pin ordering is frozen for browse pages, does not reorder search, and ignores ambiguous IDs', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' }, catalog = new SessionCatalog();
  const flat = path.join(root, 'flat'), agent = path.join(opts.env.HOME, '.omp/agent');
  fs.mkdirSync(agent, { recursive: true });
  const pins = path.join(agent, 'session-pins.json');
  const rows = Array.from({ length: 53 }, (_, i) => {
    const row = journal(flat, root, 'match saved text');
    fs.utimesSync(row.file, 1700000000 + i, 1700000000 + i);
    return row;
  });
  journal(flat, root, 'ambiguous chat', { id: rows[2].id, name: 'duplicate.jsonl' });
  const old = rows[0].id, newest = rows.at(-1).id;
  fs.writeFileSync(pins, JSON.stringify([old, rows[2].id]));
  const first = await catalog.list(opts);
  assert.equal(first.sessions[0].id, old);
  assert.equal(first.sessions[0].pinned, true);
  assert.equal((await catalog.search({ query: 'match saved text' })).hits[0].row.id, newest);
  fs.writeFileSync(pins, JSON.stringify([rows[1].id]));
  const second = await catalog.list({ ...opts, cursor: first.nextCursor });
  const all = [...first.sessions, ...second.sessions];
  assert.equal(new Set(all.map(row => row.handle)).size, 54);
  assert.deepEqual(all.filter(row => row.pinned).map(row => row.id), [old]);
  assert.ok(all.filter(row => row.id === rows[2].id).every(row => row.unavailableReason && !row.pinned));
  const refreshed = await catalog.list(opts);
  assert.equal(refreshed.sessions[0].id, rows[1].id);
  assert.equal(refreshed.sessions[0].pinned, true);
  assert.equal((await catalog.list({ ...opts, cursor: first.nextCursor })).status, 'unavailable');
});

test('flat journal scope permits saved search and CLI pins but refuses archive restore before a dialog', { skip: !omp }, async t => {
  const { setSessionPinned } = require('./session-pin.cjs');
  const { restoreSessionArchive } = require('./session-restore.cjs');
  const root = scratch(t), opts = scope(root), flat = path.join(root, 'flat'), catalog = new SessionCatalog();
  opts.version = (await probe(omp)).version;
  opts.env.PI_CODING_AGENT_SESSION_DIR = flat;
  const { id } = journal(flat, root, 'flat shared response');
  const page = await catalog.list(opts);
  assert.equal((await catalog.search({ query: 'flat shared response' })).hits[0].row.id, id);
  const common = { catalog, snapshot: catalog.currentScope(), executable: omp, version: opts.version, env: opts.env,
    signal: new AbortController().signal, isCurrent: () => true };
  const refused = await restoreSessionArchive({ ...common, pick: () => assert.fail('flat restore must refuse before opening a dialog') });
  assert.equal(refused.status, 'unavailable');
  assert.match(refused.message, /custom session directory/);
  const pinned = await setSessionPinned({ handle: page.sessions[0].handle, pinned: true },
    { ...common, helper: path.join(__dirname, 'omp-pin.mjs') });
  assert.equal(pinned.status, 'done', pinned.message);
  assert.equal((await catalog.list(opts)).sessions[0].pinned, true);
});

test('saved-title search reuses normalized title keys per snapshot, paginates, refreshes, and rejects stale cursors', async t => {
  const root = scratch(t), opts = { ...scope(root), sessionDir: 'flat' }, catalog = new SessionCatalog();
  const flat = path.join(root, 'flat');
  // 28 matching titles (> SEARCH_PAGE 24), one untitled row, and an exact match.
  const rows = [];
  for (let i = 0; i < 28; i++) {
    const r = journal(flat, root, `body ${i}`, { header: { title: i === 5 ? '  Alpha   Beta  ' : `Alpha Beta Topic ${i}` } });
    fs.utimesSync(r.file, 1700001000 + i, 1700001000 + i);
    rows.push(r);
  }
  const untitled = journal(flat, root, 'no saved title here');
  fs.utimesSync(untitled.file, 1700002000, 1700002000);
  await catalog.list(opts);

  const page1 = await catalog.search({ query: '  ALPHA   beta ' });
  assert.equal(page1.status, 'ready');
  assert.equal(page1.hits.length, 24);
  assert.equal(page1.hits[0].row.id, rows[5].id, 'exact normalized title comes first');
  assert.ok(page1.nextCursor);

  const page2 = await catalog.search({ query: 'alpha beta', cursor: page1.nextCursor });
  assert.equal(page2.status, 'ready');
  assert.equal(page2.hits.length, 4);
  // Stale cursor rejected
  const stale = await catalog.search({ query: 'alpha beta', cursor: page1.nextCursor });
  assert.equal(stale.status, 'unavailable');

  // Repeated normalized and different queries on the same snapshot
  const topic12 = await catalog.search({ query: 'topic 12' });
  assert.equal(topic12.status, 'ready');
  assert.deepEqual(topic12.hits.map(h => h.row.id), [rows[12].id]);

  // Title changed on refresh must not serve stale titleKeys
  const renamed = fs.readFileSync(rows[5].file, 'utf8').replace('  Alpha   Beta  ', 'Renamed Gamma');
  fs.writeFileSync(rows[5].file, renamed);
  fs.utimesSync(rows[5].file, 1700003000, 1700003000);
  await catalog.list(opts);
  const afterRefresh = await catalog.search({ query: 'renamed gamma' });
  assert.equal(afterRefresh.status, 'ready');
  assert.deepEqual(afterRefresh.hits.map(h => h.row.id), [rows[5].id]);
  const oldExact = await catalog.search({ query: 'alpha beta' });
  assert.equal(oldExact.hits.some(h => h.row.id === rows[5].id), false);
});

test('native parent links resolve only verified rows in the same catalog and expire on removal', async t => {
  const root = scratch(t), directory = path.join(root, 'journals'), catalog = new SessionCatalog();
  const opts = { ...scope(root), sessionDir: directory };
  const source = journal(directory, root, 'Parent');
  const child = journal(directory, root, 'Child', { header: { parentSession: source.file } });
  const external = journal(path.join(root, 'other-profile'), root, 'Unrelated');
  const forged = journal(directory, root, 'External reference', { header: { parentSession: external.file } });
  const continuation = journal(directory, root, 'Continuation', { header: { parentSession: source.id, continuationOf: source.id } });
  const list = await rows(catalog, opts);
  const get = id => list.find(row => row.id === id).handle;
  const preview = await catalog.preview(get(child.id));
  assert.equal(preview.parentLink.status, 'ready');
  assert.equal(preview.parentLink.row.id, source.id);
  assert.equal(preview.parentLink.row.path, undefined);
  assert.deepEqual((await catalog.preview(get(forged.id))).parentLink, { status: 'unavailable' });
  assert.equal((await catalog.preview(get(continuation.id))).parentLink, undefined);
  fs.unlinkSync(source.file);
  assert.deepEqual((await catalog.preview(get(child.id))).parentLink, { status: 'unavailable' });
});
