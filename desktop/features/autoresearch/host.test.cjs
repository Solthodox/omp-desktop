const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { inspectAutoresearch } = require('./host.cjs');
test('rejects malformed history selectors before invoking OMP', async () => {
  for (const request of [{ runId: '../secret' }, { offset: -1 }, { path: '/tmp' }])
    assert.equal((await inspectAutoresearch({ request })).status, 'refused');
});
test('installed OMP reads missing history without creating project state', { skip: !process.env.OMP_DESKTOP_TEST_CLI }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-research-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  await fs.mkdir(home); await fs.mkdir(cwd);
  const result = await inspectAutoresearch({ cwd, executable: process.env.OMP_DESKTOP_TEST_CLI,
    version: '19.6.1', profile: { mode: 'default' }, env: { HOME: home, OMP_AUTORESEARCH_DB_DIR: path.join(root, 'experiments') },
    helper: path.join(__dirname, 'read-bridge.mjs') });
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.deepEqual(result.experiments, []);
  assert.deepEqual(await fs.readdir(cwd), []);
  await assert.rejects(fs.stat(path.join(root, 'experiments')), { code: 'ENOENT' });
});
test('installed OMP reads persisted iterations, refuses unknown schemas and preserves the database', { skip: !process.env.OMP_DESKTOP_TEST_CLI }, async t => {
  const { execFileSync } = require('node:child_process');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-research-db-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project'), storage = path.join(root, 'storage');
  await fs.mkdir(home); await fs.mkdir(cwd); await fs.mkdir(storage);
  const key = '--' + cwd.replace(/^\//, '').replaceAll('/', '-') + '--';
  const db = path.join(storage, key + '.db');
  execFileSync('python3', ['-c', `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.executescript("""PRAGMA user_version=1;
CREATE TABLE sessions(id INTEGER PRIMARY KEY,name,goal,branch,primary_metric,metric_unit,direction,current_segment,max_iterations,notes,closed_at,baseline_commit);
INSERT INTO sessions VALUES(1,'fixture','Optimize',NULL,'latency','ms','lower',0,3,'fixture notes',NULL,NULL);
CREATE TABLE runs(id INTEGER PRIMARY KEY,session_id,segment,started_at,completed_at,duration_ms,exit_code,timed_out,status,description,metric,parsed_primary,commit_hash,flagged,flagged_reason,abandoned_at,log_path);
INSERT INTO runs VALUES(1,1,0,100,200,100,0,0,'keep','Simplified loop',10,10,NULL,0,NULL,NULL,'/outside/refused');""")
c.commit();c.close()`, db]);
  const before = await fs.readFile(db);
  const options = { cwd, executable: process.env.OMP_DESKTOP_TEST_CLI, version: '19.6.1', profile: { mode: 'default' },
    env: { HOME: home, OMP_AUTORESEARCH_DB_DIR: storage }, helper: path.join(__dirname, 'read-bridge.mjs') };
  const result = await inspectAutoresearch({ ...options, request: { experimentId: 1, runId: 1 } });
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.detail.description, 'Simplified loop');
  assert.equal(result.runs[0].metric, 10);
  assert.equal(result.log.unavailable, true);
  assert.equal(result.patchUnavailable, true);
  assert.deepEqual(await fs.readFile(db), before);
  const artifacts = path.join(storage, key);
  await fs.mkdir(artifacts);
  const log = path.join(artifacts, 'benchmark.log');
  await fs.writeFile(log, 'token=PRIVATE_SENTINEL\n' + 'x'.repeat(70000));
  const setLog = target => execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("UPDATE runs SET log_path=?",(sys.argv[2],)); c.commit(); c.close()', db, target]);
  setLog(log);
  const preview = await inspectAutoresearch({ ...options, request: { experimentId: 1, runId: 1 } });
  assert.equal(preview.log.truncated, true);
  assert.doesNotMatch(preview.log.text, /PRIVATE_SENTINEL/);
  const link = path.join(artifacts, 'linked.log');
  await fs.symlink(log, link);
  setLog(link);
  assert.equal((await inspectAutoresearch({ ...options, request: { experimentId: 1, runId: 1 } })).log.unavailable, true);
  const git = args => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']);
  await fs.writeFile(path.join(cwd, 'changed.txt'), 'recorded implementation\n');
  git(['add', '.']);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'recorded experiment']);
  const commit = git(['rev-parse', 'HEAD']);
  execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("UPDATE runs SET commit_hash=?",(sys.argv[2],)); c.commit(); c.close()', db, commit]);
  const retained = await inspectAutoresearch({ ...options, request: { experimentId: 1, runId: 1 } });
  assert.match(retained.patch, /\+recorded implementation/);
  assert.equal(git(['status', '--porcelain']), '');
  execFileSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("PRAGMA user_version=999"); c.close()', db]);
  assert.equal((await inspectAutoresearch(options)).status, 'unavailable');
});
