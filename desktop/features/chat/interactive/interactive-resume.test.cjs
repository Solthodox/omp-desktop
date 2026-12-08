const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../../test/helpers/resume-fixture.cjs');
const { readChosenJournal } = require('../../sessions/catalog/omp-metadata.cjs');
const { createInteractiveOwner, safeTurn } = require('./interactive-owner.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('interactive IPC preserves only bounded, non-sensitive tool intent', () => {
  const base = { kind: 'tool', toolCallId: 'tool-1', name: 'read', state: 'running' };
  assert.equal(safeTurn({ ...base, intent: 'Preparing disposable profile tests' }).intent,
    'Preparing disposable profile tests');
  for (const intent of ['Authorization: Bearer PRIVATE', '.env.local', 'x'.repeat(161)]) {
    const safe = safeTurn({ ...base, intent });
    assert.equal(safe.intent, undefined);
    assert.doesNotMatch(JSON.stringify(safe), /PRIVATE/);
  }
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
  assert.equal(update.notes[1].note, 'Sensitive preview withheld.');
  assert.equal(update.notes[1].severity, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(update)) < 256 * 1024);
  assert.equal(safeTurn({ kind: 'advisor', notes: [{ note: 'token=PRIVATE_SENTINEL' }] }).notes[0].note,
    'Sensitive preview withheld.');
  assert.equal(safeTurn({ kind: 'advisor', notes: [] }), null);
});
test('real OMP PTY resumes the exact saved CLI journal and continues it once',
  { skip: !omp || process.platform !== 'linux', timeout: 60000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let owner, terminal = '';
    let rejectIdentity;
    const rejected = new Promise(resolve => { rejectIdentity = resolve; });
    t.after(async () => { try { await owner?.close(); } finally { await fixture.close(); } });
    if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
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
