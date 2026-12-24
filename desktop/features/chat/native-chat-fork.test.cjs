const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { RpcConnection } = require('./rpc-connection.cjs');
const { SessionCatalog } = require('../sessions/session-catalog.cjs');
const { prepareResume } = require('../sessions/session-resume.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { readSessionBranch } = require('../sessions/session-branch.cjs');

const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
const identity = file => {
  const stat = fs.statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
};

function setupFake(t, { behavior = 'ok', pending = false, stale = false, toolBatch = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-native-fork-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const source = path.join(root, 'source.jsonl'), child = path.join(root, 'child.jsonl');
  const prompt = { type: 'message', id: 'prompt', parentId: null, message: { role: 'user', content: 'question' } };
  const answer = { type: 'message', id: 'answer', parentId: 'prompt', message: {
    role: 'assistant', content: [{ type: 'text', text: 'answer' },
      ...(toolBatch ? [{ type: 'toolCall', id: 'call1', name: 'read', arguments: {} }] : [])], stopReason: 'stop',
  } };
  const result = { type: 'message', id: 'tool', parentId: 'answer', message: { role: 'toolResult', toolCallId: 'call1' } };
  const later = { type: 'message', id: 'later', parentId: toolBatch ? 'tool' : 'answer',
    message: { role: 'user', content: 'later prompt' } };
  const records = [prompt, answer, ...(toolBatch ? [result] : []), later];
  const write = (file, id, entries, parentSession) => fs.writeFileSync(file,
    [{ type: 'session', id, cwd, version: 3, ...(parentSession && { parentSession }) }, ...entries]
      .map(record => JSON.stringify(record)).join('\n') + '\n');
  write(source, 'source', records);
  const originalHash = hash(source);
  const writer = new RpcConnection('/unused/omp', {}, { version: '19.6.1' });
  writer.validated = true;
  writer.mode = 'text';
  writer.decoder.version = 2;
  writer.cwd = cwd;
  writer.model = { provider: 'fixture', id: 'local' };
  writer.target = { id: 'source', path: source, cwd, identity: identity(source) };
  writer.sessionFile = source;
  let current = { id: 'source', path: source, records };
  const requests = [];
  writer.stop = async () => { writer.stopping = true; };
  writer.child = { stdin: { write(line) {
    const request = JSON.parse(line), { type } = request;
    requests.push(request);
    let data, success = true, error;
    switch (type) {
      case 'get_state':
        data = { sessionId: current.id, sessionFile: current.path, model: writer.model, isSettled: true,
          queuedMessageCount: pending ? 1 : 0, hasPendingAsyncWork: false,
          queuedMessages: { steering: [], followUp: [], liveSteered: false } };
        break;
      case 'get_entries':
        data = { leafId: stale ? 'other' : current.records.at(-1)?.id, entries: current.records };
        break;
      case 'get_session_lease':
        data = { held: [behavior === 'wrongLease' && current.id === 'child' ? 'source' : current.id], unknown: [] };
        break;
      case 'fork':
        if (behavior === 'unsupported') { success = false; error = 'Unknown command: fork'; break; }
        if (behavior === 'cancel') { data = { cancelled: true }; break; }
        assert.equal(request.entryId, 'answer');
        const copied = records.slice(0, behavior === 'wrongCut' ? 1 : toolBatch ? 3 : 2);
        write(child, 'child', copied, behavior === 'wrongParent' ? '/wrong.jsonl' : source);
        current = { id: 'child', path: child, records: copied };
        if (behavior === 'changeSource') fs.appendFileSync(source, '\n');
        data = behavior === 'badAck' ? {} : { cancelled: false };
        break;
      default: assert.fail(`Unexpected RPC request ${type}`);
    }
    queueMicrotask(() => writer.frame({ type: 'response', command: type, id: request.id, success, data, error }));
  } } };
  return { writer, source, child, requests, originalHash };
}

for (const toolBatch of [false, true]) test(`native RPC fork retains a verified inclusive ${toolBatch ? 'tool batch' : 'assistant'} prefix`, async t => {
  const f = setupFake(t, { toolBatch });
  const result = await f.writer.forkAtMessage('answer', 'later');
  assert.equal(result.status, 'branched');
  assert.deepEqual(result.prefixEntryIds, ['prompt', 'answer', ...(toolBatch ? ['tool'] : [])]);
  assert.equal(hash(f.source), f.originalHash);
  assert.equal(f.writer.target.id, 'child');
  assert.deepEqual(f.requests.filter(req => req.type === 'fork').map(req => req.entryId), ['answer']);
  assert.equal(Object.keys(result).includes('sourcePath'), false);
  assert.equal(Object.keys(result).includes('branchPath'), false);
});

test('fork rejects stale, busy and non-assistant targets before any mutation', async t => {
  for (const options of [{ stale: true }, { pending: true }, {}]) {
    const f = setupFake(t, options);
    await assert.rejects(f.writer.forkAtMessage(options.stale || options.pending ? 'answer' : 'prompt', 'later'));
    assert.equal(f.requests.some(req => req.type === 'fork'), false);
    assert.equal(f.writer.target.id, 'source');
    assert.equal(hash(f.source), f.originalHash);
  }
});

test('native cancellation and unsupported command leave original writer usable', async t => {
  for (const behavior of ['cancel', 'unsupported']) {
    const f = setupFake(t, { behavior });
    if (behavior === 'cancel') assert.deepEqual(await f.writer.forkAtMessage('answer', 'later'), { status: 'cancelled' });
    else await assert.rejects(f.writer.forkAtMessage('answer', 'later'), /does not support fork/);
    assert.equal(f.writer.target.id, 'source');
    assert.equal(f.writer.stopping, false);
    assert.equal(f.writer.checking, false);
    assert.equal(hash(f.source), f.originalHash);
    assert.equal(fs.existsSync(f.child), false);
  }
});

test('bad native reply, ancestry, source mutation, or lease transition fail closed', async t => {
  for (const behavior of ['badAck','wrongCut','wrongParent','changeSource','wrongLease']) {
    const f = setupFake(t, { behavior });
    await assert.rejects(f.writer.forkAtMessage('answer', 'later'), error => error.uncertain === true);
    assert.equal(f.writer.stopping, true);
    assert.equal(f.requests.filter(req => req.type === 'fork').length, 1);
  }
});

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('installed OMP writer forks the chosen assistant with zero provider calls, source intact and both journals reopenable',
  { skip: !omp, timeout: 120000 }, async t => {
    const f = await createResumeFixture(omp);
    let desktop;
    t.after(async () => { try { await desktop?.stop(); } finally { await f.close(); } });
    const cwd = f.project('native-chat-fork');
    const oracle = await f.cliWriter(cwd);
    await oracle.prompt('first marker');
    await oracle.prompt('second marker');
    const before = await oracle.command('get_state');
    await oracle.close();
    const catalog = new SessionCatalog();
    const list = async () => {
      const page = await catalog.list({ cwd, profile: f.profile, version: f.version, env: f.env });
      assert.equal(page.status, 'ready', page.message);
      return page.sessions;
    };
    const sourceRow = (await list()).find(row => row.id === before.sessionId);
    assert.ok(sourceRow);
    const prepared = await prepareResume(catalog, sourceRow.handle, omp, { env: f.env, version: f.version });
    assert.equal(prepared.status, 'ready', prepared.message);
    desktop = new RpcConnection(omp, { cwd, profile: f.profile, mode: 'text' }, { env: f.env, resume: prepared.resume });
    const ready = await desktop.start();
    assert.equal(ready.status, 'ready', ready.message);
    assert.equal(ready.sessionId, before.sessionId);
    const prefix = await readSessionBranch(before.sessionFile, desktop.target);
    const selected = prefix.entries.find(entry => entry.role === 'assistant');
    const initialHash = hash(before.sessionFile), calls = f.server.completionCalls;
    const fork = await desktop.forkAtMessage(selected.entryId, prefix.entries.at(-1).entryId);
    assert.equal(fork.status, 'branched');
    assert.notEqual(fork.sessionId, before.sessionId);
    assert.equal(hash(before.sessionFile), initialHash);
    assert.equal(f.server.completionCalls, calls);
    const childPath = desktop.target.path;
    const records = read(childPath);
    assert.equal(records.find(record => record.type === 'session').parentSession, before.sessionFile);
    assert.deepEqual(records.filter(record => record.type === 'message').map(record => record.id),
      prefix.entries.filter(entry => entry.type === 'message').slice(0, 2).map(entry => entry.entryId));
    const childRow = (await list()).find(row => row.id === fork.sessionId);
    const preview = await catalog.preview(childRow.handle);
    assert.equal(preview.status, 'ready', preview.message);
    assert.equal(preview.parentLink.status, 'ready');
    assert.equal(preview.parentLink.row.id, before.sessionId);
    await desktop.stop(); desktop = undefined;
    const reopen = await f.cliWriter(cwd, childPath);
    assert.equal((await reopen.command('get_state')).sessionId, fork.sessionId);
    await reopen.prompt('child-only marker');
    await reopen.close();
    const original = await f.cliWriter(cwd, before.sessionFile);
    assert.equal((await original.command('get_state')).sessionId, before.sessionId);
    const { entries } = await original.command('get_entries');
    assert.deepEqual(entries.filter(entry => entry.message?.role === 'user').map(entry =>
      entry.message.content.filter(block => block.type === 'text').map(block => block.text).join('')),
      ['first marker','second marker']);
    await original.close();
  });
