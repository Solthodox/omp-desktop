const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');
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
    method: 'remote', tokensBefore: 644_000, tokensAfter: 13_000,
    summary: 'Context summary', preserveData: { privateProviderData: 'HIDDEN' } },
  { type: 'custom_message', id: 'extension', parentId: 'compact', display: true, content: 'Visible extension', details: { private: 'HIDDEN' } },
  { type: 'custom_message', id: 'skill', parentId: 'extension', customType: 'skill-prompt', attribution: 'user',
    content: 'HIDDEN skill instructions', details: { name: 'art', args: 'help me choose' } },
  message('answer', 'skill', 'assistant', [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'text', text: '\u001b[31m<literal>\u001b[0m' }],
    { providerPayload: { account: 'HIDDEN' } }),
  message('private-text', 'answer', 'user', 'Authorization: Bearer VISIBLE_CREDENTIAL_TEXT'),
  { ...message('late', 'a0000002', 'assistant', 'Off-branch late answer'), activeLeafId: 'private-text' },
  { type: 'custom', id: 'plan-preview', parentId: 'private-text', customType: 'omp-desktop.plan-review',
    data: { recordId: 'omp-desktop-plan-review:review-1:preview', kind: 'preview',
      content: '# Plan review: Fixture\n\n## Steps\n\n1. Preserve the journal branch.' } });
  const before = inventory(f.root), catalog = new SessionCatalog();
  const handle = await select(catalog, f.options, chat.id), rows = await ready(catalog, handle);
  assert.deepEqual(rows.map(r => r.role === 'tool' ? r.name : r.text), [
    chat.messages.a0000001, chat.messages.a0000003, 'generate_image', chat.messages.a0000005,
    'Context summary', 'Visible extension', '/skill:art help me choose', '<literal>',
    'Authorization: Bearer VISIBLE_CREDENTIAL_TEXT', '# Plan review: Fixture\n\n## Steps\n\n1. Preserve the journal branch.',
  ]);
  assert.deepEqual(rows[4], { role: 'compaction', text: 'Context summary', method: 'remote',
    tokensBefore: 644_000, tokensAfter: 13_000 });
  assert.deepEqual(rows.at(-1).planReceipt, {
    recordId: 'omp-desktop-plan-review:review-1:preview', kind: 'preview',
  });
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

test('long active branches preview correctly across buffered read-ahead chunks', async t => {
  const f = corpus(t), catalog = new SessionCatalog();
  let parent = f.chat.leaf;
  const entries = [], expected = [];
  for (let i = 0; i < 360; i++) {
    const id = `long-${i}`, role = i % 2 ? 'assistant' : 'user';
    const text = `LONG-${i}-` + 'x'.repeat(3000);
    entries.push(message(id, parent, role, text, role === 'assistant' ? { stopReason: 'stop' } : {}));
    expected.push(text);
    parent = id;
  }
  append(f.file, ...entries);
  assert.ok(fs.statSync(f.file).size > 1024 * 1024, 'journal spans multiple read-ahead chunks');
  const handle = await select(catalog, f.options, f.chat.id);
  const rows = await ready(catalog, handle);
  assert.equal(rows.at(-1).text, expected.at(-1));
  assert.equal(rows.filter(row => row.entryId?.startsWith('long-')).length, 360);
  assert.doesNotMatch(JSON.stringify(rows), /HIDDEN|Off-branch/);
});

test('fresh execution previews the exact reviewed branch, or the native approved plan when its source cannot be verified', async t => {
  const f = corpus(t);
  const childId = 'fixture-fresh-execution';
  const child = path.join(path.dirname(f.file), 'fresh-execution.jsonl');
  const planPath = 'local://PLAN.md';
  const receipt = (id, parentId, recordId, kind, content) => ({
    type: 'custom', id, parentId, customType: 'omp-desktop.plan-review', data: { recordId, kind, content },
  });
  append(f.file,
    receipt('review-checkpoint', f.chat.leaf, 'omp-desktop-plan-review:test:preview', 'preview', '# Reviewed plan\n\nPlan body.'),
    receipt('decision-checkpoint', 'review-checkpoint', 'omp-desktop-plan-review:test:decision:execute',
      'decision', 'Yes, implement it'),
    message('later-node', f.chat.leaf, 'user', 'Do not include this other branch.'));
  const before = inventory(f.root);
  function seed(sourceId) {
    fs.writeFileSync(child, '');
    append(child, { type: 'session', version: 3, id: childId, cwd: f.chat.cwd, timestamp: '2026-12-05T10:00:00Z' },
      ...(sourceId ? [{ type: 'custom', id: 'origin', parentId: null, customType: 'omp-desktop.plan-origin',
        data: { sourceId, reviewId: 'test', decisionId: 'decision-checkpoint' } }] : []),
      { type: 'mode_change', id: 'approved-mode', parentId: sourceId ? 'origin' : null, mode: 'none',
        data: { approvedPlanFilePath: planPath } },
      message('native-plan', 'approved-mode', 'developer', [{ type: 'text',
        text: `Plan approved.\n\n<instruction>\nHidden instructions\n</instruction>\n\n<plan path="${planPath}">\nPlan body.\n</plan>\n\n<critical>\nHidden reminder\n</critical>` }],
      { synthetic: true }),
      message('executed', 'native-plan', 'assistant', 'Execution output.'));
  }
  const catalog = new SessionCatalog();
  seed(f.chat.id);
  const linked = await ready(catalog, await select(catalog, f.options, childId));
  assert.deepEqual(linked.slice(-4).map(row => row.text),
    ['# Reviewed plan\n\nPlan body.', 'Yes, implement it', 'OMP started execution with fresh context.', 'Execution output.']);
  assert.ok(linked.some(row => row.archived && row.text === f.chat.messages.a0000001));
  assert.ok(linked.filter(row => row.archived).every(row => !row.originalPrompt && !row.entryId));
  assert.doesNotMatch(JSON.stringify(linked), /other branch|Hidden instructions|Hidden reminder/);
  for (const source of [undefined, f.manifest.sessions.find(row => row.cwd !== f.chat.cwd).id, 'removed-session']) {
    seed(source);
    const fallback = await ready(catalog, await select(catalog, f.options, childId));
    assert.deepEqual(fallback.filter(row => row.planReceipt?.fallback).map(row => [row.planReceipt.kind, row.text]), [
      ['preview', '# Plan review: Approved plan\n\nPlan body.'],
      ['approval', 'Plan approved'],
    ]);
    assert.equal(fallback.some(row => row.archived), false);
    assert.doesNotMatch(JSON.stringify(fallback), /Hidden instructions|Hidden reminder/);
  }
  fs.unlinkSync(child);
  assert.deepEqual(inventory(f.root), before);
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
    [() => fs.truncateSync(file, 17 * 1024 * 1024), /16 MiB/],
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

test('readSessionPreview projects unresolved pendingPlanReview for reopened Plan Mode chats and clears it on decision or user turn', async t => {
  const f = corpus(t), catalog = new SessionCatalog(), { file, chat } = f;
  const original = fs.readFileSync(file);
  const custom = (id, parentId, data) => ({
    type: 'custom', id, parentId, timestamp: '2026-04-12T10:00:00.000Z',
    customType: 'omp-desktop.plan-review', data,
  });
  const baseLeaf = (await catalog.preview(await select(catalog, f.options, chat.id))).leafId;

  // (a) Unresolved :preview with explicit options & title
  append(file, custom('pr1', baseLeaf, {
    recordId: 'omp-desktop-plan-review:rev-1:preview',
    reviewId: 'rev-1',
    kind: 'preview',
    title: 'Migration Plan',
    content: '# Plan review: Migration Plan\n\nStep 1: migrate schema.',
    options: [
      { id: 'execute', label: 'Yes, implement it', enabled: true, roleTiers: ['default'] },
      { id: 'refine', label: 'Request changes', enabled: true },
    ],
  }));
  let preview = await catalog.preview(await select(catalog, f.options, chat.id));
  assert.equal(preview.status, 'ready');
  assert.deepEqual(preview.pendingPlanReview, {
    reviewId: 'rev-1',
    title: 'Migration Plan',
    content: 'Step 1: migrate schema.',
    options: [
      { id: 'execute', label: 'Yes, implement it', enabled: true, roleTiers: ['default'] },
      { id: 'refine', label: 'Request changes', enabled: true },
    ],
  });

  // (b) :decision:save keeps pendingPlanReview intact
  append(file, custom('pr2', 'pr1', {
    recordId: 'omp-desktop-plan-review:rev-1:decision:save',
    reviewId: 'rev-1',
    kind: 'decision',
    content: 'Save this plan',
  }));
  preview = await catalog.preview(await select(catalog, f.options, chat.id));
  assert.equal(preview.pendingPlanReview?.reviewId, 'rev-1');

  // (c) :decision:execute clears pendingPlanReview
  append(file, custom('pr3', 'pr2', {
    recordId: 'omp-desktop-plan-review:rev-1:decision:execute',
    reviewId: 'rev-1',
    kind: 'decision',
    content: 'Yes, implement it',
  }));
  preview = await catalog.preview(await select(catalog, f.options, chat.id));
  assert.equal(preview.pendingPlanReview, undefined);

  // (d) Legacy :preview without persisted options falls back to default 5 options, cleared by subsequent user turn
  fs.writeFileSync(file, original);
  append(file, custom('pr4', baseLeaf, {
    recordId: 'omp-desktop-plan-review:rev-legacy:preview',
    kind: 'preview',
    content: '# Plan review: Legacy Plan\n\nLegacy body',
  }));
  preview = await catalog.preview(await select(catalog, f.options, chat.id));
  assert.equal(preview.pendingPlanReview?.reviewId, 'rev-legacy');
  assert.equal(preview.pendingPlanReview?.title, 'Legacy Plan');
  assert.equal(preview.pendingPlanReview?.content, 'Legacy body');
  assert.equal(preview.pendingPlanReview?.options.length, 5);

  append(file, message('u-after', 'pr4', 'user', 'Actually never mind, do something else.'));
  preview = await catalog.preview(await select(catalog, f.options, chat.id));
  assert.equal(preview.pendingPlanReview, undefined);
});
