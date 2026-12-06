const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { SessionCatalog } = require('./session-catalog.cjs');
const { probe } = require('../installation/discovery.cjs');
const { RpcConnection } = require('../chat/rpc-connection.cjs');
const { createServer } = require('../../../scripts/local-text-provider.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');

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
    assert.notEqual((await catalog.list({ ...opts, version: '200.0.0' })).status, 'ready');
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
