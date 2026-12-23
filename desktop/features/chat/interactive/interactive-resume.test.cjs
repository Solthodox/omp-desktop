const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../../test/helpers/resume-fixture.cjs');
const { readChosenJournal } = require('../../sessions/catalog/omp-metadata.cjs');
const { createInteractiveOwner, safeTurn } = require('./interactive-owner.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('interactive IPC preserves bounded tool intent and fields without withholding content', () => {
  const base = { kind: 'tool', toolCallId: 'tool-1', name: 'read', state: 'running' };
  assert.equal(safeTurn({ ...base, intent: 'Preparing disposable profile tests' }).intent,
    'Preparing disposable profile tests');
  for (const intent of ['Authorization: Bearer PRIVATE', '.env.local']) {
    assert.equal(safeTurn({ ...base, intent }).intent, intent);
  }
  assert.equal(safeTurn({ ...base, intent: 'x'.repeat(161) }).intent, undefined);
  const projected = safeTurn({ ...base, argumentsText: 'path: .env\ncontent: token=PRIVATE',
    resultText: 'Authorization: Bearer PRIVATE', primaryTarget: '.env' });
  assert.equal(projected.argumentsText, 'path: .env\ncontent: token=PRIVATE');
  assert.equal(projected.resultText, 'Authorization: Bearer PRIVATE');
  assert.equal(projected.primaryTarget, '.env');
});

test('interactive IPC bounds and sanitizes structured Advisor notes', () => {
  const update = safeTurn({ kind: 'advisor', notes: [
    { note: '<svg onload=alert(1)>'.repeat(500), severity: 'blocker', advisor: 'reviewer' },
    { note: 'token=PRIVATE_SENTINEL', severity: 'invalid' },
    ...Array.from({ length: 20 }, (_, index) => ({ note: `note ${index}` })),
  ] });
  assert.equal(update.kind, 'advisor');
  assert.equal(update.notes.length, 16);
  assert.equal(update.notes[0].note.length, 4096);
  assert.equal(update.notes[0].severity, 'blocker');
  assert.equal(update.notes[1].note, 'token=PRIVATE_SENTINEL');
  assert.equal(update.notes[1].severity, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(update)) < 256 * 1024);
  assert.equal(safeTurn({ kind: 'advisor', notes: [{ note: 'token=PRIVATE_SENTINEL' }] }).notes[0].note,
    'token=PRIVATE_SENTINEL');
  assert.equal(safeTurn({ kind: 'advisor', notes: [] }), null);
});
test('real OMP PTY resumes the exact saved CLI journal and continues it once',
  { skip: !omp || process.platform !== 'linux', timeout: 60000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let owner, terminal = '';
    let rejectIdentity;
    const rejected = new Promise(resolve => { rejectIdentity = resolve; });
    t.after(async () => { try { await owner?.close(); } finally { await fixture.close(); } });
    if (!require('../../installation/version-compat.cjs').supportsNativeDesktopFeatures(fixture.version)) return t.skip('Requires OMP native desktop features.');
    const cwd = fixture.project('interactive-resume');
    const saved = await fixture.seedChat(cwd, { text: 'seed north workspace', expectedReply: 'NORTH-SAVED-REPLY' });
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
    const row = await readChosenJournal(saved.file, fixture.version);
    assert.equal(row.status, 'ready');
    const resume = { id: saved.id, path: saved.file, identity: row.identity, cwd, profile: fixture.profile, version: fixture.version };
    owner = createInteractiveOwner({
      executable: omp, selection: { cwd, profile: fixture.profile, mode: 'tools' }, resume,
      version: fixture.version, env: fixture.env,
      validateIdentity: async current => current.id === saved.id && current.path === saved.file &&
        (await readChosenJournal(saved.file, fixture.version)).identity === resume.identity,
      onTerminal: bytes => { terminal = (terminal + bytes.toString('utf8')).slice(-1600); return true; },
      onEvent: event => { if (event.type === 'session' && event.status === 'identity-changed') rejectIdentity(); },
    });
    let result;
    try { result = await owner.start(); }
    catch (error) { throw new Error(`Saved PTY resume refused: ${error.message}; terminal=${terminal.slice(-800)}`); }
    assert.equal(result.status, 'ready');
    assert.equal(result.sessionId, saved.id);
    assert.equal(result.sessionFile, saved.file);
    assert.equal(owner.settingsEnabled, true);
    const roleChoices = await owner.settingsRequest('roleChoices', {
      operation: 'roleChoices',
      scope: { token: 'verified-interactive-root', cwd, agentDir: fixture.agent, configFiles: [], requested: 'global', sessionId: saved.id },
      payload: { role: 'plan' },
    });
    assert.equal(roleChoices.status, 'ok', JSON.stringify(roleChoices));
    assert.ok(roleChoices.choices.some(choice => !choice.value.startsWith('@')), 'Plan role exposes no eligible model choices.');
    assert.equal((await owner.send('desktop round trip')).status, 'admitted');
    const start = Date.now();
    while (!fs.readFileSync(saved.file, 'utf8').includes('DESKTOP-ROUND-TRIP-REPLY')) {
      if (Date.now() - start > 12000) throw new Error('The saved journal did not record the OMP reply.');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(owner.currentSession.sessionId, saved.id);
    const held = fixture.server.holdNextReply();
    try {
      assert.equal((await owner.send('Check the fixture after journal replacement.')).status, 'admitted');
      await held.entered;
      const replacement = `${saved.file}.replacement`;
      fs.copyFileSync(saved.file, replacement);
      fs.renameSync(replacement, saved.file);
    } finally { held.release(); }
    let deadline;
    try {
      await Promise.race([rejected, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('OMP did not report the changed journal identity.')), 5000);
      })]);
    } finally { clearTimeout(deadline); }
    await assert.rejects(owner.send('Do not send into the replacement.'), /current verified writer/);
  });

test('Plan paginates the live inventory and retries an unconfirmed Ask without delivering twice',
  { skip: !omp, timeout: 45000 }, async t => {
    const { createPtyTransport } = require('./pty-transport.cjs');
    const { createSettingsHostAdapter } = require('../../settings/settings-host.cjs');
    const { until } = require('../../../test/helpers/electron-window.cjs');
    const fixture = await createResumeFixture(omp, { reasoningModel: 'test-reasoning' });
    const cwd = fixture.project('plan-recovery');
    const events = [], updates = [];
    let attempts = 0;
    const owner = createInteractiveOwner({
      executable: omp, selection: { cwd, profile: fixture.profile, mode: 'tools' },
      newSession: true, version: fixture.version,
      env: { ...fixture.env, OMP_SKIP_SETUP: '1', OMP_OFFLINE: '1' },
      validateIdentity: async scope => scope.cwd === cwd && scope.path.startsWith(fixture.root + path.sep),
      transportFactory: async options => {
        const transport = await createPtyTransport(options);
        return { ...transport, writeSideband(line, limit) {
          if (JSON.parse(line).method === 'answerAskForm' && ++attempts === 1) return false;
          return transport.writeSideband(line, limit);
        } };
      },
      showForm: async () => ({ data: { drink: 'coffee', cups: 2 } }),
      onEvent: event => events.push(event), onTurn: update => updates.push(update),
    });
    t.after(async () => { try { await owner.close(); } finally { await fixture.close(); } });
    const started = await owner.start();
    assert.equal(started.status, 'ready');
    assert.equal((await owner.setMode('plan', 'enter')).status, 'changed');
    const choice = await owner.setChatOption({ provider: 'localfixture', id: 'test-reasoning' });
    assert.equal(choice.status, 'ready', choice.message);
    assert.deepEqual(choice.levels, ['low', 'high']);
    assert.equal((await owner.setChatOption({ effort: 'high' })).effort, 'high');
    assert.equal((await owner.setChatOption({ effort: 'max' })).status, 'refused');
    assert.equal((await owner.send('fixture ask form')).status, 'admitted');
    const failed = await until(() => events.find(event => event.type === 'question' && event.state === 'failed'));
    assert.equal(fixture.server.toolReceipts.length, 0);
    const scope = { token: 'fixture', executable: omp, version: fixture.version, cwd,
      agentDir: fixture.agent, configFiles: [], sessionId: started.sessionId };
    const settings = createSettingsHostAdapter({ resolveScope: async () => scope,
      bridge: { request: (_namespace, message) => owner.settingsRequest(message.operation, message) } });
    let page = await settings.listSettings();
    const ids = [];
    while (true) {
      assert.equal(page.status, 'ok', JSON.stringify(page).slice(0, 200));
      ids.push(...page.items.map(row => row.id));
      if (!page.nextCursor) break;
      page = await settings.listSettings({ cursor: page.nextCursor });
    }
    assert.equal(ids.length, new Set(ids).size);
    if (fixture.version === '19.6.1') assert.equal(ids.length, 698);
    assert.ok(ids.length > 600);
    const advisor = (await settings.listSettings({ query: 'advisor.enabled' })).items.find(row => row.id === 'advisor.enabled');
    assert.equal((await settings.applySetting({ token: advisor.token, edit: { kind: 'set', value: true } })).status, 'busy');
    assert.equal(await owner.recoverQuestion('different-question', 'retry'), false);
    const retry = owner.recoverQuestion(failed.id, 'retry');
    assert.equal(await owner.recoverQuestion(failed.id, 'retry'), false);
    assert.equal(await retry, true);
    await until(() => updates.some(update => update.kind === 'result' && update.status === 'completed'));
    assert.equal(attempts, 2);
    assert.equal(fixture.server.toolReceipts.length, 1);
    const options = await owner.getChatOptions();
    assert.equal(options.current.id, 'test-reasoning');
    assert.equal(options.effort, 'high');
  });

test('Plan image sends through enterPlan, send, and steer with single local projection and rejects malformed images',
  { skip: !omp || process.platform !== 'linux', timeout: 60000 }, async t => {
    const { createHash } = require('node:crypto');
    const { blobSizedPng } = require('../../../test/helpers/png-fixture.cjs');
    const { until } = require('../../../test/helpers/electron-window.cjs');
    const digest = data => createHash('sha256').update(data).digest('hex');

    const fixture = await createResumeFixture(omp);
    const cwd = fixture.project('plan-image-owner');
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\nimages:\n  noAutoResize: true\n');
    const pngBuf = blobSizedPng();
    const expectedDigest = digest(pngBuf);
    const validImg = { type: 'image', mimeType: 'image/png', data: pngBuf.toString('base64') };

    const providerRequests = [];
    fixture.server.prependListener('request', req => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return;
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const { messages } = JSON.parse(Buffer.concat(chunks));
        const lastUser = [...messages].reverse().find(m => m.role === 'user');
        const parts = !lastUser ? [] : typeof lastUser.content === 'string'
          ? [{ type: 'text', text: lastUser.content }] : lastUser.content || [];
        providerRequests.push({
          text: parts.filter(p => p.type === 'text').map(p => p.text).join('\n'),
          images: parts.filter(p => p.type === 'image_url').map(p => digest(Buffer.from(p.image_url.url.split(',')[1], 'base64'))),
        });
      });
    });

    const updates = [];
    const owner = createInteractiveOwner({
      executable: omp,
      selection: { cwd, profile: fixture.profile, mode: 'tools' },
      newSession: true,
      version: fixture.version,
      env: { ...fixture.env, OMP_SKIP_SETUP: '1', OMP_OFFLINE: '1' },
      validateIdentity: async scope => scope.cwd === cwd && scope.path.startsWith(fixture.root + path.sep),
      onTurn: update => updates.push(update),
    });
    t.after(async () => { try { await owner.close(); } finally { await fixture.close(); } });
    const started = await owner.start();
    assert.equal(started.status, 'ready');

    // 1. enterPlan(text, images) on idle writer
    const r1 = await owner.enterPlan('PLAN_ENTER_IMG', [validImg]);
    assert.equal(r1.status, 'admitted', JSON.stringify(r1));
    await until(() => updates.some(u => u.kind === 'result' && u.settled), 15000);
    const userTurns1 = updates.filter(u => u.kind === 'user');
    assert.equal(userTurns1.length, 1);
    assert.equal(userTurns1[0].images?.length, 1);
    assert.equal(userTurns1[0].steered, undefined);
    assert.ok(providerRequests.some(r => r.text.includes('PLAN_ENTER_IMG') && r.images.includes(expectedDigest)));

    // 2. send in Plan (image-only) + steer with image while reply is held
    const settledBefore = updates.filter(u => u.kind === 'result' && u.settled).length;
    const reqsBeforeSend = providerRequests.length;
    const held = fixture.server.holdNextReply();
    try {
      const r2 = await owner.send('', [validImg]);
      assert.equal(r2.status, 'admitted', JSON.stringify(r2));
      await held.entered;
      const r3 = await owner.steer('PLAN_STEER_IMG', [validImg]);
      assert.equal(r3.status, 'admitted', JSON.stringify(r3));
    } finally {
      held.release();
    }
    await until(() => updates.filter(u => u.kind === 'result' && u.settled).length > settledBefore, 20000);
    const userTurnsAfter = updates.filter(u => u.kind === 'user');
    assert.equal(userTurnsAfter.length, 3, 'single local projection per admission');
    assert.equal(userTurnsAfter[1].images?.length, 1);
    assert.equal(userTurnsAfter[2].steered, true);
    assert.equal(userTurnsAfter[2].images?.length, 1);
    const afterReqs = providerRequests.slice(reqsBeforeSend);
    assert.ok(afterReqs.some(r => r.images.includes(expectedDigest)), 'send delivered image to provider');
    assert.ok(afterReqs.some(r => r.text.includes('PLAN_STEER_IMG') && r.images.includes(expectedDigest)), 'steer delivered image to provider');

    // 3. Malformed image yields refusal and no new turn or provider request
    const turnsBeforeBad = updates.filter(u => u.kind === 'user').length;
    const reqsBeforeBad = providerRequests.length;
    const bad = await owner.send('bad image', [{ type: 'image', mimeType: 'image/png', data: 'not-valid' }]);
    assert.equal(bad.status, 'refused');
    assert.equal(updates.filter(u => u.kind === 'user').length, turnsBeforeBad);
    assert.equal(providerRequests.length, reqsBeforeBad);
  });
