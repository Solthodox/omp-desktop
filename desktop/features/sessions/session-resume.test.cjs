const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { RpcConnection } = require('../chat/rpc-connection.cjs');
const { SessionCatalog } = require('./session-catalog.cjs');
const { prepareResume } = require('./session-resume.cjs');
const { createResumeFixture, OFF_BRANCH } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp, timeout: 120000 };
const scripts = path.resolve(__dirname, '../../../scripts');
const hash = data => createHash('sha256').update(data).digest('hex');

async function fixture(t) {
  const f = await createResumeFixture(omp);
  const connections = new Set();
  t.after(async () => { try { await Promise.all([...connections].map(c => c.stop())); } finally { await f.close(); } });
  const catalog = new SessionCatalog();
  async function rows(cwd, profile = f.profile) {
    const result = await catalog.list({ cwd, profile, env: f.env, version: f.version });
    assert.equal(result.status, 'ready', result.message);
    return result.sessions;
  }
  async function handle(chat) {
    const row = (await rows(chat.cwd)).find(row => row.id === chat.id);
    assert.ok(row, `Expected selected session ${chat.id}`);
    return row.handle;
  }
  const prepare = (handle, env = f.env) => prepareResume(catalog, handle, omp, { env, version: f.version });
  async function checked(chat) {
    const result = await prepare(await handle(chat));
    assert.equal(result.status, 'ready', result.message);
    assert.deepEqual([result.resume.path, result.resume.id, result.resume.cwd], [chat.file, chat.id, chat.cwd]);
    return result.resume;
  }
  function desktop(cwd, opts) {
    const c = new RpcConnection(omp, { cwd, profile: f.profile, mode: 'text' }, { env: f.env, ...opts });
    connections.add(c);
    return c;
  }
  return { ...f, rows, handle, prepare, checked, desktop };
}

function activeMessages({ entries, leafId }) {
  const index = new Map(entries.map(e => [e.id, e]));
  const active = [];
  for (let id = leafId; id;) {
    const e = index.get(id);
    assert.ok(e, `Exported leaf chain lost ${id}`);
    if (e.type === 'message') active.push(e.message);
    id = e.parentId;
  }
  return active.reverse();
}
function text(m) {
  return typeof m.content === 'string' ? m.content : m.content.filter(b => b.type === 'text').map(b => b.text).join('');
}
function transcript(messages) { return messages.map(m => [m.role, text(m)]); }
function snapshot(root) {
  root = path.join(root, 'sessions');
  return fs.readdirSync(root, { recursive: true }).filter(p => p.endsWith('.jsonl')).sort()
    .map(p => [p, hash(fs.readFileSync(path.join(root, p)))]);
}
async function desktopTurn(c, message, { checkIdentity = false } = {}) {
  const events = [], end = Promise.withResolvers();
  const timer = setTimeout(() => end.reject(new Error(`Desktop turn did not finish (${events.map(e => e.kind)})`)), 15000);
  c.onTurn = event => {
    events.push(event);
    if (event.kind === 'error' || event.kind === 'identity-error') end.reject(new Error(event.message));
    if (events.some(e => e.kind === 'settled' || (e.kind === 'result' && e.settled)) &&
        (!checkIdentity || events.some(e => e.kind === 'identity'))) end.resolve();
  };
  try {
    const [admitted] = await Promise.all([c.prompt(message), end.promise]);
    assert.equal(admitted.status, 'admitted');
    assert.equal(events.find(e => e.kind === 'result')?.status, 'completed');
    return events;
  } finally { clearTimeout(timer); }
}

test('first admission in the home workspace persists the selected identity and never reopens a missing journal', options, async t => {
  const f = await fixture(t);
  for (const cwd of [f.env.HOME, f.project('ordinary workspace')]) {
    const before = f.server.completionCalls;
    const c = f.desktop(cwd, { newSession: true, version: f.version });
    const ready = await c.start(), message = 'First prompt in this workspace';
    const events = await desktopTurn(c, message, { checkIdentity: true });
    assert.equal(events.find(e => e.kind === 'identity').sessionId, ready.sessionId);
    await c.stop();
    const saved = { cwd, id: ready.sessionId, file: c.sessionFile };
    const resume = await f.checked(saved);
    const restored = f.desktop(cwd, { resume });
    const reopened = await restored.start();
    assert.deepEqual(reopened.history.map(m => [m.role, m.text]),
      [['user', message], ['assistant', 'Hello from OMP.']]);
    await restored.stop();
    assert.equal(f.server.completionCalls, before + 1);
    fs.unlinkSync(saved.file);
    await assert.rejects(f.desktop(cwd, { resume }).start(), /selected journal was removed, replaced/i);
    assert.equal(fs.existsSync(saved.file), false);
    assert.equal(f.server.completionCalls, before + 1);
  }
});

test('CLI → desktop → fresh CLI: exact identity, active leaf, hydrated PNG and one durable desktop reply; New chat is separate', options, async t => {
  const f = await fixture(t);
  const corpus = path.join(f.root, 'pictures');
  execFileSync('python3', ['-B', path.join(scripts, 'make_file_fixture.py'), corpus]);
  const image = { type: 'image', mimeType: 'image/png', data: fs.readFileSync(path.join(corpus, 'North project/nested/tile.png'), 'base64') };
  // Test the saved PNG contract rather than an OMP-normalized WebP. This is
  // the fixture profile's own setting, not a desktop launch override.
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'images:\n  noAutoResize: true\n');
  const north = await f.seedChat(f.project('north'), { text: 'North active image check', image, branched: true, title: 'Shared title' });
  const south = await f.seedChat(f.project('south'), { text: 'South second CLI thread', title: 'Shared title' });
  const otherAgent = path.join(f.env.HOME, '.omp/profiles/other/agent');
  fs.mkdirSync(otherAgent, { recursive: true });
  for (const config of ['config.yml', 'models.yml']) fs.copyFileSync(path.join(f.agent, config), path.join(otherAgent, config));
  const other = await f.seedChat(south.cwd, { text: 'Other profile sentinel', profileName: 'other' });
  const before = await f.rows(north.cwd);
  assert.deepEqual(before.map(r => r.id).sort(), [north.id, south.id].sort());
  assert.ok(!before.some(r => r.id === other.id));
  assert.deepEqual(before.map(r => r.title), ['Shared title', 'Shared title']);

  const oracle = await f.exportChat(north.file), active = activeMessages(oracle);
  assert.deepEqual([oracle.header.id, oracle.header.cwd], [north.id, north.cwd]);
  assert.ok(oracle.entries.some(e => e.message && text(e.message) === OFF_BRANCH));
  assert.ok(!active.some(m => text(m) === OFF_BRANCH));
  assert.ok(active.some(m => m.role === 'assistant' && text(m) === 'RECEIVED_IMAGES:1'));
  const png = active.find(m => m.role === 'user' && text(m).includes('North active')).content.find(b => b.type === 'image');
  assert.equal(png.mimeType, 'image/png');
  assert.ok(Buffer.from(png.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));

  const c = f.desktop(north.cwd, { resume: await f.checked(north) });
  const ready = await c.start();
  assert.deepEqual([ready.protocolVersion, ready.sessionId, ready.model, c.sessionFile], [2, north.id, 'localfixture/test-local', north.file]);
  assert.deepEqual(ready.history.map(m => [m.role, m.text]), transcript(active));
  assert.deepEqual(ready.history.flatMap(m => m.images.map(b => [b.mimeType, b.data])), [[png.mimeType, png.data]]);
  const mark = 'Desktop writes exactly one turn on the selected CLI branch';
  const events = await desktopTurn(c, mark, { checkIdentity: true });
  assert.equal(events.find(e => e.kind === 'identity').sessionId, north.id);
  await c.stop();
  const reopen = await f.cliWriter(north.cwd, north.file);
  const state = await reopen.command('get_state');
  assert.deepEqual([state.sessionId, state.sessionFile], [north.id, north.file]);
  const result = await reopen.command('get_messages_page');
  const expected = [...transcript(active), ['user', mark], ['assistant', 'Hello from OMP.']];
  assert.deepEqual(transcript(result.messages), expected);
  assert.equal(result.nextCursor, undefined);
  await reopen.close();
  assert.deepEqual(transcript(activeMessages(await f.exportChat(north.file))), expected);

  // The user's auto-resume preference still points at North. The explicit New chat action
  // must get a distinct empty chat without seeding a message or editing that preference.
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'autoResume: true\n');
  const fresh = f.desktop(north.cwd, { newSession: true, version: f.version });
  const freshReady = await fresh.start();
  assert.notEqual(freshReady.sessionId, north.id);
  const newText = 'Separate desktop-created thread';
  await desktopTurn(fresh, newText, { checkIdentity: true });
  await fresh.stop();
  assert.deepEqual((await f.rows(north.cwd)).map(r => r.id).sort(), [north.id, south.id, freshReady.sessionId].sort());
  const newCli = await f.cliWriter(north.cwd, fresh.sessionFile);
  assert.equal((await newCli.command('get_state')).sessionId, freshReady.sessionId);
  assert.deepEqual(transcript((await newCli.command('get_messages_page')).messages), [['user', newText], ['assistant', 'Hello from OMP.']]);
  await newCli.close();
  assert.deepEqual(transcript(activeMessages(await f.exportChat(north.file))), expected);
});

test('real held and unknown lease observations block resume; close and retry preserves the same thread', options, async t => {
  const f = await fixture(t), cwd = f.project('lease');
  const chat = await f.seedChat(cwd, { text: 'Lease probe seed' });
  const writer = await f.cliWriter(cwd, chat.file);
  await writer.prompt('Hold this existing writer');
  const h = await f.handle(chat), calls = f.server.completionCalls, before = snapshot(f.agent);
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [chat.id], unknown: [] });
  const held = await f.prepare(h);
  assert.equal(held.status, 'unavailable'); assert.match(held.message, /retry/i);
  assert.deepEqual(snapshot(f.agent), before);
  await writer.close();
  const released = snapshot(f.agent); // orderly EOF may flush the owner’s journal
  const badDir = path.join(f.root, 'unsafe-lease-directory');
  fs.mkdirSync(badDir); fs.chmodSync(badDir, 0o755);
  const badEnv = { ...f.env, PI_TEST_SESSION_OWNERS_DIR: badDir };
  assert.deepEqual(await f.lease(cwd, chat.id, badEnv), { held: [], unknown: [chat.id] });
  const unknown = await f.prepare(h, badEnv);
  assert.equal(unknown.status, 'unavailable'); assert.match(unknown.message, /retry/i);
  assert.deepEqual(snapshot(f.agent), released);
  assert.equal(f.server.completionCalls, calls);
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [], unknown: [] });
  const free = await f.prepare(h);
  assert.equal(free.status, 'ready', free.message);
  const c = f.desktop(cwd, { resume: free.resume });
  assert.deepEqual([(await c.start()).sessionId, c.sessionFile], [chat.id, chat.file]);
  await c.stop();
});

test('post-selection replacement, deletion, empty file, new duplicate, removed project and changed scope never create a substitute', options, async t => {
  const f = await fixture(t), cwd = f.project('negative');
  const chat = await f.seedChat(cwd, { text: 'Do not replace this conversation' });
  const calls = f.server.completionCalls, { file } = chat, original = fs.readFileSync(file);
  const moved = `${file}.moved`, duplicate = path.join(path.dirname(file), 'ambiguous.jsonl');
  for (const [label, change, restore] of [
    ['gone', () => fs.renameSync(file, moved), () => fs.renameSync(moved, file)],
    ['replaced with identical bytes', () => { fs.renameSync(file, moved); fs.copyFileSync(moved, file); },
      () => { fs.unlinkSync(file); fs.renameSync(moved, file); }],
    ['empty', () => fs.truncateSync(file), () => fs.writeFileSync(file, original)],
    ['ambiguous', () => fs.copyFileSync(file, duplicate), () => fs.unlinkSync(duplicate)],
    ['missing cwd', () => fs.renameSync(cwd, `${cwd}.moved`), () => fs.renameSync(`${cwd}.moved`, cwd)],
    ['changed profile', () => f.rows(cwd, { mode: 'default' }), () => {}],
  ]) {
    const h = await f.handle(chat);
    await change();
    try {
      const before = snapshot(f.agent);
      assert.equal((await f.prepare(h)).status, 'unavailable', label);
      assert.deepEqual(snapshot(f.agent), before, label);
      assert.equal(f.server.completionCalls, calls, label);
    } finally { restore(); }
  }
});

test('missing saved model fails closed despite an available default model', options, async t => {
  const f = await fixture(t), corpus = path.join(f.root, 'unconfigured-model');
  execFileSync('python3', ['-B', path.join(scripts, 'make_session_fixture.py'), corpus]);
  const { sessions } = JSON.parse(fs.readFileSync(path.join(corpus, 'manifest.json')));
  const row = sessions[1]; // Explicitly *negative* corpus: openai/fixture-model is not configured.
  const dir = path.join(f.agent, 'sessions', 'fixture-legacy');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(row.journal));
  fs.copyFileSync(path.join(corpus, row.journal), file);
  const c = f.desktop(row.cwd, { resume: await f.checked({ ...row, file }) });
  const before = snapshot(f.agent), calls = f.server.completionCalls;
  await assert.rejects(c.start(), /expected: openai\/fixture-model; actual: (?:unavailable|localfixture\/test-local)/i);
  await assert.rejects(c.prompt('Must never reach the configured fallback'));
  assert.equal(f.server.completionCalls, calls);
  assert.deepEqual(snapshot(f.agent), before);
});

test('a writer wins after the free probe: preserve original, verify the sibling header and require acceptance before sending again', options, async t => {
  const f = await fixture(t), cwd = f.project('race');
  const chat = await f.seedChat(cwd, { text: 'Uncontested first CLI turn' });
  const resume = await f.checked(chat); // Real free observation, no reservation.
  const owner = await f.cliWriter(cwd, chat.file);
  await owner.prompt('Owner took the lease after desktop preflight');
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [chat.id], unknown: [] });
  const original = fs.readFileSync(chat.file), c = f.desktop(cwd, { resume });
  const ready = await c.start();
  // The installed CLI may materialize its sibling during startup or defer it until its first write.
  const change = ready.continuation ?? (await desktopTurn(c, 'Write during the race', { checkIdentity: true }))
    .find(e => e.kind === 'identity')?.continuation;
  assert.equal(change?.from, chat.id);
  assert.notEqual(change.to, chat.id);
  const calls = f.server.completionCalls;
  await assert.rejects(c.prompt('Must be blocked until explicit acceptance'));
  assert.equal(f.server.completionCalls, calls);
  if (['19.4.5', '19.4.7'].includes(f.version)) assert.equal((await c.getSessionInfo()).status, 'unavailable');
  const accepted = await c.acceptContinuation();
  assert.equal(accepted.sessionId, change.to);
  assert.notEqual(c.sessionFile, chat.file);
  if (['19.4.5', '19.4.7'].includes(f.version)) {
    const usage = await c.getSessionInfo();
    assert.equal(usage.status, 'ready');
    assert.equal(usage.info.id, change.to);
    assert.equal(usage.info.journal, path.basename(c.sessionFile));
  }
  const sibling = await f.exportChat(c.sessionFile);
  assert.deepEqual([sibling.header.id, sibling.header.cwd, sibling.header.continuationOf], [change.to, cwd, chat.id]);
  await desktopTurn(c, 'Accepted only the verified sibling');
  await c.stop();
  assert.deepEqual(fs.readFileSync(chat.file), original);
  assert.ok(activeMessages(await f.exportChat(c.sessionFile)).some(m => text(m) === 'Accepted only the verified sibling'));
  await owner.close();
});

// Force small real pages. Disturb the *second* cursor once; OMP, not a mock, rejects it. A
// partially appended first page would leave a duplicate in the final projected conversation.
function stalePageOnce(observations) {
  return (bin, args, opts) => {
    const child = spawn(bin, args, opts), write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (line, ...rest) => {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_messages_page') {
        cmd.limit = 1;
        if (!cmd.cursor) observations.starts++;
        else if (!observations.disturbed) {
          observations.disturbed = true;
          const cursor = JSON.parse(Buffer.from(cmd.cursor, 'base64url'));
          cursor.sessionId += '-stale';
          cmd.cursor = Buffer.from(JSON.stringify(cursor)).toString('base64url');
        }
        return write(JSON.stringify(cmd) + '\n', ...rest);
      }
      return write(line, ...rest);
    };
    return child;
  };
}
test('stale cursor restarts from zero; repeatedly busy and incomplete v1 cannot admit a resumed prompt', options, async t => {
  const f = await fixture(t), cwd = f.project('pagination');
  const chat = await f.seedChat(cwd, { text: 'Paged CLI history' });
  const resume = await f.checked(chat), control = activeMessages(await f.exportChat(chat.file));
  const observations = { starts: 0, disturbed: false };
  const paged = f.desktop(cwd, { resume, launch: stalePageOnce(observations) });
  assert.deepEqual((await paged.start()).history.map(m => [m.role, m.text]), transcript(control));
  assert.deepEqual(observations, { starts: 2, disturbed: true });
  await paged.stop();

  for (const fault of ['busy', 'v1']) {
    const c = f.desktop(cwd, { resume });
    const frame = c.frame.bind(c);
    let busyCount = 0;
    c.frame = actual => {
      if (fault === 'v1' && actual.type === 'ready') return frame({ ...actual, supportedProtocolVersions: [1] });
      if (fault === 'busy' && actual.type === 'response' && actual.command === 'get_messages_page') {
        busyCount++;
        return frame({ type: actual.type, id: actual.id, command: actual.command, success: false, code: 'session_busy', error: 'Cannot page messages while the session is changing' });
      }
      return frame(actual);
    };
    const calls = f.server.completionCalls;
    await assert.rejects(c.start());
    if (fault === 'busy') assert.equal(busyCount, 2, 'bounded retry of the complete busy snapshot');
    await assert.rejects(c.prompt('Do not send into an incomplete transcript'));
    assert.equal(f.server.completionCalls, calls);
  }
});

test('disconnect during asynchronous cwd preflight never spawns a writer', async () => {
  let launches = 0;
  const c = new RpcConnection(process.execPath, { cwd: __dirname, profile: { mode: 'default' }, mode: 'text' },
    { launch() { launches++; throw new Error('Unexpected launch after disconnection'); } });
  const starting = c.start();
  await c.stop();
  await assert.rejects(starting);
  assert.equal(launches, 0);
});
