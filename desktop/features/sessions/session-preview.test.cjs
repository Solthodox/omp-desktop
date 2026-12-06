const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { crc32, deflateSync } = require('node:zlib');
const { SessionCatalog } = require('./session-catalog.cjs');
const { createResumeFixture, OFF_BRANCH } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const scripts = path.resolve(__dirname, '../../../scripts');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function inventory(root) {
  return fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(item => {
    const file = path.join(root, item.name);
    return [item.name, item.isDirectory() ? inventory(file) : item.isSymbolicLink() ? fs.readlinkSync(file) : hash(fs.readFileSync(file))];
  });
}
function corpus(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'omp passive '));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'corpus');
  execFileSync('python3', ['-B', path.join(scripts, 'make_session_fixture.py'), root]);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json')));
  const chat = manifest.sessions[0], file = path.join(root, chat.journal);
  const env = { HOME: path.join(root, 'home'), TMPDIR: path.join(temp, 'tmp') };
  return { root, manifest, chat, file, options: { cwd: chat.cwd, env, version: '19.4.5', profile: { mode: 'default' } } };
}
async function select(catalog, options, id) {
  const page = await catalog.list(options);
  assert.equal(page.status, 'ready', page.message);
  return page.sessions.find(row => row.id === id).handle;
}
async function ready(catalog, handle) {
  const result = await catalog.preview(handle);
  assert.equal(result.status, 'ready', result.message);
  return result.history;
}
const append = (file, ...entries) => fs.appendFileSync(file, entries.map(e => JSON.stringify(e) + '\n').join(''));
const message = (id, parentId, role, content, extra) => ({ type: 'message', id, parentId, message: { role, content, ...extra } });

// No executable, manager, standalone profile or credentials required to read a listed file.
test('whole chronological active branch, summaries, tool results and two original PNG blobs; never the sibling or hidden payloads', async t => {
  const f = corpus(t), { chat, manifest, file } = f;
  fs.writeFileSync(file + '.bak', 'backup must remain untouched');
  append(file, { type: 'compaction', id: 'compact', parentId: chat.leaf, firstKeptEntryId: chat.leaf,
    summary: 'Context summary', preserveData: { privateProviderData: 'HIDDEN' } },
  { type: 'custom_message', id: 'extension', parentId: 'compact', display: true, content: 'Visible extension', details: { private: 'HIDDEN' } },
  { type: 'custom_message', id: 'skill', parentId: 'extension', customType: 'skill-prompt', attribution: 'user',
    content: 'HIDDEN skill instructions', details: { name: 'art', args: 'help me choose' } },
  message('answer', 'skill', 'assistant', [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'text', text: '\u001b[31m<literal>\u001b[0m' }],
    { providerPayload: { account: 'HIDDEN' } }),
  message('private-text', 'answer', 'user', 'Authorization: Bearer HIDDEN'),
  { ...message('late', 'a0000002', 'assistant', 'Off-branch late answer'), activeLeafId: 'private-text' });
  const before = inventory(f.root), catalog = new SessionCatalog();
  const handle = await select(catalog, f.options, chat.id), rows = await ready(catalog, handle);
  assert.deepEqual(rows.map(r => r.role === 'tool' ? r.name : r.text), [
    chat.messages.a0000001, chat.messages.a0000003, 'generate_image', chat.messages.a0000005,
    'OMP compacted the model context.\nContext summary', 'Visible extension', '/skill:art help me choose', '<literal>', 'Sensitive preview withheld.',
  ]);
  assert.equal(rows[2].resultText, chat.messages.a0000004);
  assert.equal(rows[2].state, 'completed');
  assert.deepEqual(rows.flatMap(row => row.images ?? []).map(({ data, width, height }) => [hash(Buffer.from(data, 'base64')), width, height]),
    manifest.attachments.map(({ sha256, width, height }) => [sha256, width, height]));
  assert.doesNotMatch(JSON.stringify(rows), /HIDDEN|Off-branch|\.jsonl|\x1b/);
  assert.deepEqual(inventory(f.root), before);
  // A clear supersedes the preceding conversation, not just an earlier compaction.
  append(file, { type: 'reset_boundary', id: 'reset', parentId: 'private-text' }, message('new', 'reset', 'user', 'After clear'));
  assert.deepEqual((await ready(catalog, handle)).map(row => row.text), ['OMP cleared the conversation before this point.', 'After clear']);
  append(file, { type: 'model_usage', id: 'cleared-leaf', parentId: 'late', activeLeafId: null });
  assert.deepEqual(await ready(catalog, handle), []);
});

test('external journal reads only the effective profile blob directory; invalid, replaced or linked media never cross the bridge', async t => {
  const f = corpus(t), { manifest, file, chat } = f, catalog = new SessionCatalog();
  const flat = path.join(f.root, 'external'), data = path.join(f.root, 'xdg'), blobs = path.join(data, 'omp/profiles/qa/blobs');
  fs.mkdirSync(flat); fs.mkdirSync(blobs, { recursive: true });
  const journal = path.join(flat, 'elsewhere.jsonl');
  fs.renameSync(file, journal);
  const [input, output] = manifest.attachments, inputFile = path.join(f.root, input.file), outputFile = path.join(f.root, output.file);
  const good = fs.readFileSync(inputFile);
  fs.writeFileSync(path.join(blobs, input.sha256), good);
  fs.symlinkSync(outputFile, path.join(blobs, output.sha256)); // bytes/digest match; still not a granted file
  const opts = { ...f.options, profile: { mode: 'named', name: 'qa' }, env: { ...f.options.env, XDG_DATA_HOME: data, PI_CODING_AGENT_SESSION_DIR: flat } };
  const handle = await select(catalog, opts, chat.id);
  const ref = data => ({ type: 'image', mimeType: 'image/png', data });
  append(journal, message('unavailable', chat.leaf, 'user', [ref(`blob:sha256:${'0'.repeat(64)}`), ref(`blob:sha256:../${input.sha256}`),
    { ...ref(good.toString('base64')), mimeType: 'image/svg+xml' }, { type: 'audio', data: 'PRIVATE' }]));
  const rows = await ready(catalog, handle);
  assert.equal(rows[0].images[0].data, good.toString('base64'));
  assert.equal(rows[2].unavailableAttachments, 1);
  assert.equal(rows.at(-2).unavailableAttachments, 3);
  assert.match(rows.at(-1).text, /cannot display/);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|blob:|image\/svg|xdg/);
  fs.writeFileSync(path.join(blobs, input.sha256), fs.readFileSync(outputFile)); // valid PNG under the wrong hash
  assert.equal((await ready(catalog, handle))[0].unavailableAttachments, 1);
  // Same digest exists under HOME's default profile; an absent named store must never fall back to it.
  fs.renameSync(blobs, blobs + '-away');
  assert.equal((await ready(catalog, handle))[0].unavailableAttachments, 1);
});

test('incomplete, oversized, cyclic, replaced and expired selections fail explicitly without partial rows or path leaks', async t => {
  const f = corpus(t), catalog = new SessionCatalog(), { file, chat } = f;
  const handle = await select(catalog, f.options, chat.id), original = fs.readFileSync(file);
  for (const [change, diagnostic] of [
    [() => fs.appendFileSync(file, '{"private":"UNPUBLISHED"'), /invalid|incomplete/],
    [() => append(file, message('cycle', 'cycle', 'user', 'UNPUBLISHED')), /invalid|incomplete/],
    [() => fs.truncateSync(file, 65 * 1024 * 1024), /64 MiB/],
  ]) {
    change();
    const result = await catalog.preview(handle);
    assert.equal(result.status, 'unavailable'); assert.match(result.message, diagnostic);
    assert.equal(result.history, undefined); assert.ok(!JSON.stringify(result).includes(file));
    fs.writeFileSync(file, original);
  }
  fs.renameSync(file, file + '.original'); fs.writeFileSync(file, original);
  for (const invalid of [handle, file, { path: file }]) assert.equal((await catalog.preview(invalid)).status, 'unavailable');
  const fresh = await select(catalog, f.options, chat.id);
  assert.notEqual(fresh, handle); catalog.clear();
  assert.equal((await catalog.preview(fresh)).status, 'unavailable');
});

// OMP keeps small pictures inline. The distinct pixel rows make this real PNG
// large enough to go through its >= 1024 base64-character blob-storage path.
function blobSizedPng() {
  function chunk(type, data) {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const ihdr = Buffer.alloc(13); // 32 × 32, 8-bit grayscale
  ihdr.writeUInt32BE(32); ihdr.writeUInt32BE(32, 4); ihdr[8] = 8;
  const pixels = Buffer.alloc(33 * 32); // each row starts with filter byte zero
  for (let y = 0; y < 32; y++) createHash('sha256').update(`fixture row ${y}`).digest().copy(pixels, 33 * y + 1);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

test('passive projection agrees with a real held CLI writer while preserving the same files, provider call count and owner',
  { skip: !omp || process.platform !== 'linux', timeout: 90000 }, async t => {
    const f = await createResumeFixture(omp);
    t.after(() => f.close());
    const cwd = f.project('north');
    fs.appendFileSync(path.join(f.agent, 'config.yml'), 'images:\n  noAutoResize: true\n');
    const image = blobSizedPng(), png = image.toString('base64');
    const chat = await f.seedChat(cwd, { text: 'North active image check', branched: true, image: { type: 'image', mimeType: 'image/png', data: png } });
    const writer = await f.cliWriter(cwd, chat.file);
    await writer.prompt('Owned by the CLI');
    const { messages, nextCursor } = await writer.command('get_messages_page');
    assert.equal(nextCursor, undefined);
    const visible = messages.filter(m => m.role === 'user' || m.role === 'assistant').map(m => [m.role,
      typeof m.content === 'string' ? m.content : m.content.filter(b => b.type === 'text').map(b => b.text).join('\n')]);
    const leases = { held: [chat.id], unknown: [] }, calls = f.server.completionCalls;
    assert.deepEqual(await f.lease(cwd, chat.id), leases);
    const journals = path.join(f.agent, 'sessions'), blobs = path.join(f.agent, 'blobs');
    assert.ok(fs.readFileSync(chat.file, 'utf8').includes(`blob:sha256:${hash(image)}`), 'the held writer persisted the original image as a blob');
    const before = [inventory(journals), inventory(blobs)];
    const catalog = new SessionCatalog(), handle = await select(catalog, { cwd, profile: f.profile, env: f.env, version: f.version }, chat.id);
    const rows = await ready(catalog, handle);
    assert.deepEqual(rows.filter(r => r.role === 'user' || r.role === 'assistant').map(r => [r.role, r.text]), visible);
    assert.deepEqual(rows.flatMap(r => r.images ?? []).map(i => i.data), [png]);
    assert.ok(!JSON.stringify(rows).includes(OFF_BRANCH));
    assert.deepEqual([inventory(journals), inventory(blobs)], before);
    assert.deepEqual(await f.lease(cwd, chat.id), leases);
    assert.equal(f.server.completionCalls, calls);
  });
