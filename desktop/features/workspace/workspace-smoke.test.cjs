const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { inflateSync } = require('node:zlib');
const { checkInstalledPackage, prepareWorkspace, listWorkspaceChats, resumeCommand } = require('../../../scripts/workspace-smoke.cjs');

const run = promisify(execFile);
const linux = process.platform === 'linux';
const omp = process.env.OMP_DESKTOP_TEST_CLI;
const model = 'localfixture/test-local';

// Simulate launching from an account with a configured flat session directory,
// a broker, and provider credentials, without using anyone's real journals as probes.
function decoyAccount(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "workspace smoke's account "));
  const home = path.join(parent, 'outside home'), tmp = path.join(parent, 'temporary files');
  for (const dir of [home, tmp]) fs.mkdirSync(dir, { mode: 0o700 });
  const flat = path.join(home, 'flat sessions');
  fs.mkdirSync(flat);
  const sentinel = path.join(flat, 'untouched.jsonl');
  fs.writeFileSync(sentinel, 'not a smoke session\n');
  const incoming = { HOME: home, TMPDIR: tmp, USERPROFILE: home, XDG_DATA_HOME: path.join(home, 'data'),
    PI_CODING_AGENT_SESSION_DIR: flat, PI_CODING_AGENT_DIR: path.join(home, 'agent'), OMP_PROFILE: 'outside',
    PI_TEST_RUNTIME: '1', PI_TEST_SESSION_OWNERS_DIR: path.join(home, 'owners'),
    OPENAI_API_KEY: 'outside-key', OPENAI_BASE_URL: 'http://127.0.0.1:1', OMP_AUTH_BROKER_TOKEN: 'outside-token',
    OMP_AUTH_BROKER_URL: 'http://127.0.0.1:1', SSH_AUTH_SOCK: path.join(home, 'agent.sock') };
  const previous = Object.fromEntries(Object.keys(incoming).map(key => [key, process.env[key]]));
  Object.assign(process.env, incoming);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(parent, { recursive: true, force: true });
  });
  return { home, tmp, sentinel };
}

function inside(root, item) {
  assert.ok(path.isAbsolute(item) && item.startsWith(root + path.sep), `Expected a path inside the disposable workspace: ${item}`);
}

function checkFiles({ cwd }, side, expectedPixels) {
  const bytes = name => fs.readFileSync(path.join(cwd, name));
  assert.equal(bytes('marker.txt').toString(), `${side}-FILE-MARKER\n`);
  assert.ok(bytes('nested/guide.txt').toString().includes(`${side}-FILE-MARKER`));
  assert.equal(fs.existsSync(path.join(cwd, 'approved.txt')), false);
  const png = bytes('tile.png');
  assert.deepEqual(bytes('nested/tile.png'), png);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2, 1]);
  // make_file_fixture.py emits one IDAT containing a single unfiltered RGBA scanline.
  assert.equal(png.toString('ascii', 37, 41), 'IDAT');
  assert.deepEqual([...inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)))], [0, ...expectedPixels]);
}

async function transcript(f, row) {
  const { header, entries } = await f.exportChat(row.file);
  assert.deepEqual([header.id, header.cwd], [row.id, row.cwd]);
  return entries.filter(e => e.type === 'message').map(({ message }) => {
    if (message.role === 'assistant') assert.equal(`${message.provider}/${message.model}`, model);
    const text = typeof message.content === 'string' ? message.content :
      message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    return [message.role, text];
  });
}

test('fixture rejects a relative or non-OMP executable without leaving a workspace', { skip: !linux }, async t => {
  const { tmp } = decoyAccount(t);
  for (const bad of ['omp', '/bin/true']) await assert.rejects(async () => prepareWorkspace(bad), /omp|executable|absolute/i);
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('launcher refuses a missing or different installed package without starting Electron', { skip: !linux }, async t => {
  const installed = spawnSync('dpkg-query', ['-W', '-f=${Status}\t${Version}', 'omp-desktop'], { encoding: 'utf8' });
  if (installed.stdout?.trim() === `install ok installed\t${require('../../../package.json').version}`) return t.skip('requires a missing or different installed candidate');
  await assert.rejects(async () => checkInstalledPackage(), /reviewed|package|dpkg/i);
});

test('real workspace: isolated named chats, marker worktrees, owned release and printed CLI comparisons before cleanup',
  { skip: !linux || !omp, timeout: 120000 }, async t => {
    const { home, tmp, sentinel } = decoyAccount(t);
    const f = await prepareWorkspace(omp);
    try {
      const { north, south, held } = f;
      assert.equal(fs.statSync(f.root).mode & 0o777, 0o700);
      assert.deepEqual(f.profile, { mode: 'named', name: 'qa' });
      assert.equal(f.model, model);
      assert.equal(f.server.address().address, '127.0.0.1');
      for (const key of ['HOME', 'TMPDIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR']) inside(f.root, f.env[key]);
      assert.notEqual(f.env.HOME, f.env.TMPDIR);
      assert.equal(f.env.OMP_PROFILE, 'qa');
      for (const key of ['PI_CODING_AGENT_SESSION_DIR', 'PI_CODING_AGENT_DIR', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
        'OMP_AUTH_BROKER_TOKEN', 'OMP_AUTH_BROKER_URL', 'SSH_AUTH_SOCK', 'PI_TEST_RUNTIME', 'PI_TEST_SESSION_OWNERS_DIR']) {
        assert.equal(f.env[key], undefined, key);
      }
      const shell = (command, cwd, env, ...args) => {
        const task = run('/bin/sh', ['-c', command, 'workspace comparison', ...args], { cwd, env, timeout: 20000 });
        task.child.stdin.end(); // --print reads non-tty stdin in addition to positional input.
        return task;
      };
      const detected = (await shell('command -v omp', f.root, f.env)).stdout.trim();
      assert.equal(fs.realpathSync(detected), fs.realpathSync(omp));
      const config = await run(omp, ['--profile', 'qa', 'config', 'get', 'tools.approvalMode'], { env: f.env, cwd: north.cwd, timeout: 15000 });
      assert.match(config.stdout, /\balways-ask\b/);
      const originals = [north, south, held];
      for (const row of originals) { inside(f.root, fs.realpathSync(row.file)); inside(f.root, fs.realpathSync(row.cwd)); }
      assert.equal(new Set(originals.map(r => r.id)).size, 3);
      assert.deepEqual([north, south].map(r => r.cwd.split(path.sep).slice(-2)), [['north', 'app'], ['south', 'app']]);
      const journalBytes = originals.map(r => fs.readFileSync(r.file));
      const rows = await listWorkspaceChats(f);
      assert.deepEqual(originals.map(r => fs.readFileSync(r.file)), journalBytes, 'listing changed original journals');
      assert.deepEqual(rows.map(r => r.id).sort(), originals.map(r => r.id).sort());
      for (const r of originals) {
        const row = rows.find(item => item.id === r.id);
        assert.deepEqual([row.file, row.cwd, row.title], [r.file, r.cwd, r === held ? 'Held by fixture CLI' : 'Workspace comparison']);
      }
      for (const [r, reply] of [[north, 'NORTH-SAVED-REPLY'], [south, 'SOUTH-SAVED-REPLY']]) {
        assert.deepEqual((await transcript(f, r)).filter(([role]) => role === 'assistant'), [['assistant', reply]]);
      }
      checkFiles(north, 'NORTH', [255, 0, 0, 255, 0, 255, 0, 0]);
      checkFiles(south, 'SOUTH', [0, 0, 255, 255, 255, 255, 0, 255]);
      const link = path.join(north.cwd, 'nested/escape-link');
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      const target = fs.realpathSync(link);
      inside(f.root, target);
      assert.ok(!target.startsWith(north.cwd + path.sep));
      const git = (cwd, args) => run('git', args, { cwd, env: f.env, timeout: 5000 });
      const staged = (await git(north.cwd, ['diff', '--cached', '--', 'split hunks.txt'])).stdout;
      const unstaged = (await git(north.cwd, ['diff', '--', 'split hunks.txt'])).stdout;
      assert.match(staged, /^\+index: selected$/m); assert.doesNotMatch(staged, /^\+working: pending$/m);
      assert.match(unstaged, /^\+working: pending$/m); assert.doesNotMatch(unstaged, /^\+index: selected$/m);
      await assert.rejects(git(south.cwd, ['rev-parse', '--show-toplevel']), { code: 128 });

      assert.deepEqual(await f.lease(held.cwd, held.id), { held: [held.id], unknown: [] });
      // A separately materialized OMP session must appear in post-app instructions;
      // releasing the fixture's contention writer must not release this second one.
      const writer = await f.cliWriter(north.cwd);
      let fresh;
      try {
        await writer.prompt('new desktop chat');
        const state = await writer.command('get_state');
        fresh = { id: state.sessionId, file: state.sessionFile, cwd: north.cwd };
        assert.ok(!originals.some(row => row.id === fresh.id || row.file === fresh.file));
        await f.releaseWriter();
        assert.deepEqual(await f.lease(held.cwd, held.id), { held: [], unknown: [] });
        assert.deepEqual(await f.lease(fresh.cwd, fresh.id), { held: [fresh.id], unknown: [] });
      } finally { await writer.close(); }
      const finalRows = await listWorkspaceChats(f);
      assert.deepEqual(finalRows.map(r => r.id).sort(), [...originals, fresh].map(r => r.id).sort());
      const discovered = finalRows.find(r => r.id === fresh.id);
      assert.deepEqual([discovered.file, discovered.cwd], [fresh.file, fresh.cwd]);
      // Execute the copy/paste shell command from the *other* account, not from f.env.
      // A bare --resume that loses the selected binary, provider, profile or quoting cannot pass.
      for (const row of finalRows) {
        const read = row.id === north.id;
        const prompt = read ? 'fixture read' : row.id === south.id ? 'desktop round trip' : `Compare exact original ${row.id}`;
        const before = await transcript(f, row);
        if (row.id === fresh.id) assert.deepEqual(before, [['user', 'new desktop chat'], ['assistant', 'NEW-DESKTOP-CHAT-REPLY']]);
        const receipts = f.server.toolReceipts.length;
        await shell(`${resumeCommand(f, row)} --print "$1"`, home, {
          HOME: home, PATH: '/usr/bin:/bin', OMP_PROFILE: 'outside', OPENAI_BASE_URL: 'http://127.0.0.1:1',
        }, prompt);
        const after = await transcript(f, row);
        assert.deepEqual(after.slice(0, before.length), before);
        const added = after.slice(before.length);
        assert.deepEqual(added.filter(([role]) => role === 'user'), [['user', prompt]]);
        if (read) {
          const received = f.server.toolReceipts.slice(receipts);
          assert.equal(received.length, 1);
          assert.equal(received[0].prompt, prompt);
          assert.match(received[0].content, /NORTH-FILE-MARKER/);
          assert.deepEqual(added.at(-1), ['assistant', `Fixture received: ${received[0].id}`]);
        } else {
          const expected = row.id === south.id ? 'DESKTOP-ROUND-TRIP-REPLY' : 'Hello from OMP.';
          assert.deepEqual(added, [['user', prompt], ['assistant', expected]]);
        }
      }
    } finally { await f.close(); }
    assert.equal(f.server.listening, false);
    assert.equal(fs.existsSync(f.root), false);
    assert.deepEqual(fs.readdirSync(tmp), []);
    assert.deepEqual(fs.readdirSync(home), ['flat sessions']);
    assert.deepEqual(fs.readdirSync(path.dirname(sentinel)), ['untouched.jsonl']);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'not a smoke session\n');
  });

test('interrupted comparison releases the owned writer and preserves evidence', {
  skip: !linux || !omp, timeout: 60000,
}, async t => {
  const f = await prepareWorkspace(omp);
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  const original = fs.readFileSync(f.north.file);
  await f.close({ preserve: true });
  assert.equal(f.server.listening, false);
  assert.deepEqual(await f.lease(f.held.cwd, f.held.id), { held: [], unknown: [] });
  assert.deepEqual(fs.readFileSync(f.north.file), original);
  assert.ok(fs.existsSync(f.held.file) && fs.existsSync(f.south.file));
});
