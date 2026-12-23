const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { manageSessions, withMaintenanceWorker } = require('./session-management.cjs');
const { SessionCatalog } = require('./session-catalog.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const real = { skip: !omp || process.platform !== 'linux', timeout: 90000 };
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const script = path.resolve(__dirname, '../../../scripts/make_session_fixture.py');

test('maintenance denies a canceled prepare and lets an authorized child finish after abort', { skip: process.platform !== 'linux' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp maintenance handshake '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worker = path.join(root, 'worker');
  fs.writeFileSync(worker, `#!${process.execPath}
const fs = require('node:fs');
const plan = JSON.parse(fs.readFileSync(3, 'utf8'));
fs.writeSync(4, '{"event":"started"}\\n{"event":"prepared"}\\n');
const permission = fs.readFileSync(5, 'utf8');
fs.writeFileSync(plan.receipt, permission || 'canceled');
fs.writeSync(4, JSON.stringify({ event: permission ? 'done' : 'failed' }) + '\\n');
`, { mode: 0o700 });
  for (const authorized of [false, true]) {
    const receipt = path.join(root, String(authorized)), controller = new AbortController();
    let done = false;
    await withMaintenanceWorker({ executable: worker, helper: worker, signal: controller.signal,
      plan: { receipt, project: root, profile: { mode: 'default' } }, env: process.env }, async ({ messages, apply }) => {
      for await (const frame of messages) {
        if (frame.event === 'prepared') {
          if (authorized) {
            assert.equal(apply({ apply: true }), true);
            assert.equal(apply({ apply: false }), false);
          }
          controller.abort();
          if (!authorized) {
            assert.equal(apply({ apply: true }), false);
            break;
          }
        } else if (frame.event === 'done') done = true;
      }
    });
    assert.equal(done, authorized);
    assert.equal(fs.readFileSync(receipt, 'utf8'), authorized ? '{"apply":true}' : 'canceled');
  }
});
function corpus(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp scoped manage '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'corpus'); execFileSync('python3', ['-B', script, dir]);
  const { sessions, attachments } = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json')));
  const agent = path.join(dir, 'home/.omp/agent');
  const env = { HOME: path.join(dir, 'home'), TMPDIR: path.join(root, 'tmp'), PATH: '/usr/bin:/bin',
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'), XDG_CACHE_HOME: path.join(root, 'cache'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    PI_TEST_RUNTIME: '1', PI_TEST_SESSION_OWNERS_DIR: path.join(root, 'owners'), CI: 'true' };
  fs.mkdirSync(env.TMPDIR); fs.mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
  const cwd = sessions[0].cwd, profile = { mode: 'default' };
  const cli = (...args) => execFileSync(omp, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 }).trim();
  const version = cli('--version').match(/\d+\.\d+\.\d+/)[0], catalog = new SessionCatalog();
  sessions.forEach(row => { row.file = path.join(dir, row.journal); });
  const refresh = () => catalog.list({ cwd, version, profile, env });
  const manage = (handle, scope, action, confirm = () => ({ response: 1 }), writer) =>
    manageSessions({ handle, scope, action }, { executable: omp, catalog, version, env, confirm, writer });
  return { dir, agent, cwd, sessions, attachments, env, version, profile, cli, refresh, manage, catalog };
}

// The public restore command (not this adapter's parser) must consume the tar.
test('archive one exact chat with full branches, referenced PNG blobs and sidecars; restore with installed OMP', real, async t => {
  const f = corpus(t), [north, south, peer] = f.sessions;
  const before = [hash(south.file), hash(peer.file)];
  const original = fs.readFileSync(north.file);
  const source = original.toString('utf8').trim().split('\n').map(JSON.parse).filter(r => r.type === 'message');
  const side = north.file.slice(0, -6);
  fs.mkdirSync(path.join(side, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(side, 'nested', 'example'), 'OMP SIDE DATA');
  const { sessions } = await f.refresh(), row = sessions.find(r => r.id === north.id);
  const declined = await f.manage(row.handle, 'session', 'archive', dialog => {
    assert.match(dialog.message, /Archive 1 saved chat\?/); assert.ok(dialog.detail.includes(north.cwd));
    assert.ok(dialog.detail.includes(north.id)); assert.equal(dialog.defaultId, dialog.cancelId); return { response: 0 };
  });
  assert.equal(declined.status, 'canceled'); assert.ok(fs.existsSync(north.file));
  assert.equal(fs.existsSync(path.join(f.agent, 'archive')), false);
  const result = await f.manage(row.handle, 'session', 'archive');
  assert.equal(result.status, 'done', result.message); assert.equal(result.changed, 1);
  assert.equal(fs.existsSync(north.file), false); assert.equal(fs.existsSync(side), false);
  assert.deepEqual([hash(south.file), hash(peer.file)], before);
  const dest = path.join(f.agent, 'archive', 'packed-sessions');
  const batch = fs.readdirSync(dest); assert.equal(batch.length, 1);
  const tar = path.join(dest, batch[0], north.id + '.tar');
  assert.ok(result.message.includes(path.dirname(tar)));
  assert.deepEqual(execFileSync('tar', ['-xOf', tar, 'session.jsonl']), original);
  // Ensure the restore really depends on the blobs in the OMP tar.
  for (const img of f.attachments) fs.unlinkSync(path.join(f.dir, img.file));
  const restored = f.cli('--profile', 'default', 'session', 'unpack', tar, '--cwd', north.cwd);
  assert.ok(path.isAbsolute(restored));
  const entries = fs.readFileSync(restored, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.find(e => e.type === 'session').id, north.id);
  // Unpack may inline hydrated images on the newly arrived session. Compare
  // content addresses, not the installed writer's chosen persistence form.
  for (const entry of entries.filter(e => e.type === 'message')) {
    for (const block of entry.message.content) {
      if (block.type === 'image' && !block.data.startsWith('blob:sha256:')) {
        block.data = 'blob:sha256:' + createHash('sha256').update(Buffer.from(block.data, 'base64')).digest('hex');
      }
    }
  }
  assert.deepEqual(entries.filter(e => e.type === 'message'), source);
  assert.equal(fs.readFileSync(path.join(restored.slice(0, -6), 'nested/example'), 'utf8'), 'OMP SIDE DATA');
  for (const img of f.attachments) assert.equal(hash(path.join(f.dir, img.file)), img.sha256);
  assert.deepEqual([hash(south.file), hash(peer.file)], before);
});

function extra(file, cwd, id = randomUUID()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, cwd, id, title: 'fixture', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n');
  return file;
}

test('workspace delete targets the exact recorded cwd across pages and buckets, not another app, profile, or new chat during confirmation', real, async t => {
  const f = corpus(t), [north, south, peer] = f.sessions;
  const sentinel = path.join(north.cwd, 'work.txt'); fs.writeFileSync(sentinel, 'PROJECT IS NOT A SESSION');
  const group = [north.file, peer.file];
  for (let i = 0; i < 51; i++) group.push(extra(path.join(f.agent, 'sessions', 'legacy', `${i}.jsonl`), north.cwd));
  const other = extra(path.join(f.dir, 'home/.omp/profiles/other/agent/sessions/north/other.jsonl'), north.cwd);
  const controls = [sentinel, south.file, other], hashes = controls.map(hash);
  const first = await f.refresh(); assert.ok(first.nextCursor);
  const { handle } = first.sessions.find(row => row.cwd === north.cwd);
  const late = path.join(path.dirname(north.file), 'late.jsonl');
  const refused = await f.manage(handle, 'workspace', 'delete', opts => {
    assert.match(opts.message, /Delete 53 saved chats\?/); extra(late, north.cwd); return { response: 1 };
  });
  assert.equal(refused.status, 'unavailable'); assert.equal(refused.changed, 0); assert.ok([...group, late].every(p => fs.existsSync(p)));
  fs.unlinkSync(late);
  const result = await f.manage(handle, 'workspace', 'delete');
  assert.equal(result.status, 'done', result.message); assert.equal(result.changed, 53);
  assert.ok(group.every(p => !fs.existsSync(p))); assert.deepEqual(controls.map(hash), hashes);
  assert.ok(fs.statSync(north.cwd).isDirectory());
});

test('held or unknown ownership and an active desktop writer block the whole group', real, async t => {
  const f = await createResumeFixture(omp); t.after(() => f.close());
  const cwd = f.project('writer');
  const one = await f.seedChat(cwd, { text: 'protected by other writer' });
  const writer = await f.cliWriter(cwd, one.file); await writer.prompt('hold lease');
  const two = extra(path.join(path.dirname(one.file), 'second.jsonl'), cwd);
  const catalog = new SessionCatalog(), req = { version: f.version, cwd, env: f.env, profile: f.profile };
  const page = await catalog.list(req), handle = page.sessions.find(r => r.id === one.id).handle;
  const request = { handle, scope: 'workspace', action: 'delete' };
  const opts = { catalog, version: f.version, env: f.env, executable: omp, confirm: () => ({ response: 1 }) };
  const original = [hash(one.file), hash(two)];
  const held = await manageSessions(request, opts); assert.equal(held.status, 'unavailable', held.message); assert.match(held.message, /writer/);
  assert.deepEqual([hash(one.file), hash(two)], original);
  await writer.close();
  const blocked = await manageSessions(request, { ...opts, writer: () => ({ sessionId: one.id }), confirm: () => assert.fail('current writer must be refused before dialog') });
  assert.equal(blocked.status, 'unavailable'); assert.match(blocked.message, /writer/);
  const bad = path.join(f.root, 'non-private'); fs.mkdirSync(bad, { mode: 0o755 }); fs.chmodSync(bad, 0o755);
  const unknown = await manageSessions(request, { ...opts, env: { ...f.env, PI_TEST_SESSION_OWNERS_DIR: bad } });
  assert.equal(unknown.status, 'unavailable', unknown.message); assert.match(unknown.message, /unknown ownership/);
  assert.ok(fs.existsSync(one.file) && fs.existsSync(two));
});

test('archive preserves the original on missing blobs or a recovery backup, and refuses a symlink or ambiguous artifact/project collision', real, async t => {
  const f = corpus(t), [north, south] = f.sessions, before = [hash(north.file), hash(south.file)];
  const page = await f.refresh(), handle = page.sessions.find(r => r.id === north.id).handle;
  const backup = north.file + '.123.bak'; fs.copyFileSync(north.file, backup);
  const failed = await f.manage(handle, 'session', 'archive'); assert.notEqual(failed.status, 'done');
  assert.match(failed.message, /recovery backup/); assert.ok(fs.existsSync(backup)); fs.unlinkSync(backup);
  fs.unlinkSync(path.join(f.dir, f.attachments[0].file));
  const incomplete = await f.manage(handle, 'session', 'archive');
  assert.notEqual(incomplete.status, 'done'); assert.equal(incomplete.changed, 0); assert.match(incomplete.message, /not pack and verify/);
  const batches = path.join(f.agent, 'archive/packed-sessions');
  assert.ok(fs.readdirSync(batches, { recursive: true }).every(name => !name.endsWith('.tar')), 'incomplete transports must never be published as restorable archives');
  const artifacts = north.file.slice(0, -6); fs.symlinkSync(north.cwd, artifacts);
  assert.equal((await f.manage(handle, 'session', 'delete')).status, 'unavailable'); fs.unlinkSync(artifacts);
  fs.mkdirSync(artifacts); const nested = path.join(artifacts, 'actual-workspace'); fs.mkdirSync(nested);
  extra(path.join(path.dirname(south.file), 'unrelated.jsonl'), nested);
  assert.equal((await f.manage(handle, 'session', 'delete')).status, 'unavailable'); assert.ok(fs.statSync(nested).isDirectory());
  assert.deepEqual([hash(north.file), hash(south.file)], before);
});

test('a workspace newly recorded inside a selected session’s artifact tree during confirmation is never removed', real, async t => {
  const f = corpus(t), [north, south] = f.sessions;
  const { handle } = (await f.refresh()).sessions.find(r => r.id === north.id);
  const nested = path.join(north.file.slice(0, -6), 'new-project');
  fs.mkdirSync(nested, { recursive: true });
  const sentinel = path.join(nested, 'work.txt');
  fs.writeFileSync(sentinel, 'not a disposable attachment');
  const result = await f.manage(handle, 'session', 'delete', () => {
    extra(path.join(path.dirname(south.file), 'concurrent.jsonl'), nested);
    return { response: 1 };
  });
  assert.equal(result.status, 'unavailable', result.message);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'not a disposable attachment');
  assert.ok(fs.existsSync(north.file));
});

test('listSessionArchives surfaces archived chats with title/cwd/id and restoreSessionArchive restores by archivePath without pick', real, async t => {
  const { listSessionArchives, restoreSessionArchive } = require('./session-restore.cjs');
  const f = corpus(t), [north] = f.sessions;
  const { handle } = (await f.refresh()).sessions.find(r => r.id === north.id);
  const archived = await f.manage(handle, 'session', 'archive');
  assert.equal(archived.status, 'done', archived.message);

  const listed = await listSessionArchives({ snapshot: f.catalog.currentScope(), isCurrent: () => true });
  assert.equal(listed.status, 'ready', listed.message);
  const match = listed.archives.find(entry => entry.id === north.id);
  assert.ok(match, 'archived session should be listed');
  assert.equal(match.cwd, north.cwd);
  assert.ok(match.title && match.title.length > 0);
  assert.ok(fs.existsSync(match.archivePath));

  const restored = await restoreSessionArchive({
    catalog: f.catalog,
    snapshot: f.catalog.currentScope(),
    executable: omp,
    version: f.version,
    env: f.env,
    signal: new AbortController().signal,
    isCurrent: () => true,
    pick: () => assert.fail('direct archive restore must not open file or folder pickers'),
    confirm: () => ({ response: 1 }),
    writer: () => null,
    archivePath: match.archivePath,
    cwd: match.cwd,
  });
  assert.equal(restored.status, 'done', restored.message);
  assert.equal(restored.id, north.id);
});
