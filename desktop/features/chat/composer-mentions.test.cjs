'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseMentionQuery,
  parseGitStatusCounts,
  listGitMentions,
  buildMentionPalette,
} = require('./composer-mentions.cjs');

test('parseMentionQuery splits OMP mention namespaces and falls back cleanly', () => {
  assert.deepEqual(parseMentionQuery(''), { scope: 'all', query: '', namespace: null });
  assert.deepEqual(parseMentionQuery('git:main'), { scope: 'git', query: 'main', namespace: 'git' });
  assert.deepEqual(parseMentionQuery('chat:vibe'), { scope: 'chat', query: 'vibe', namespace: 'chat' });
  assert.deepEqual(parseMentionQuery('mcp:fs'), { scope: 'mcp', query: 'fs', namespace: 'mcp' });
  assert.deepEqual(parseMentionQuery('m:opus'), { scope: 'models', query: 'opus', namespace: 'm' });
  assert.deepEqual(parseMentionQuery('src/app.js', 'files'), { scope: 'files', query: 'src/app.js', namespace: null });
  // Unknown namespace (including secrets `s:`) is not promoted to a scope.
  assert.deepEqual(parseMentionQuery('s:secret'), { scope: 'all', query: 's:secret', namespace: null });
});

test('parseGitStatusCounts ignores untracked files and counts staged/unstaged tracked paths', () => {
  assert.deepEqual(parseGitStatusCounts('M  a.js\n M b.js\nMM c.js\n?? untracked.txt\n'), {
    staged: 2,
    unstaged: 2,
  });
});

test('listGitMentions projects diff, branches, commits, and tags into git:// tokens', async () => {
  const run = async (_cmd, args) => {
    if (args[0] === 'status') return { stdout: 'M  src/a.js\n M src/b.js\n' };
    if (args[0] === 'branch') return { stdout: '*\tmain\n \tfeat/mentions\n' };
    if (args[0] === 'log') return { stdout: 'abc1234\tAdd unified mentions\ndef5678\tInitial commit\n' };
    if (args[0] === 'tag') return { stdout: 'v0.9.64\n' };
    return { stdout: '' };
  };
  const all = await listGitMentions('/repo', '', { run });
  assert.ok(all.some(i => i.insertText === 'git://diff'));
  assert.ok(all.some(i => i.insertText === 'git://diff/staged'));
  assert.ok(all.some(i => i.insertText === 'git://branch/main' && i.detail === 'current branch'));
  assert.ok(all.some(i => i.insertText === 'git://commit/abc1234' && i.label === 'Add unified mentions'));
  assert.ok(all.some(i => i.insertText === 'git://tag/v0.9.64'));

  const filtered = await listGitMentions('/repo', 'mentions', { run });
  assert.equal(filtered.length, 2);
});

test('buildMentionPalette surfaces namespace shortcuts on empty @ and formats OMP tokens per scope', () => {
  const sample = {
    files: [{ relative: 'src/app.js' }, { relative: 'docs/guide.md' }],
    git: [{ id: 'git:diff:uncommitted', category: 'git', label: 'Uncommitted changes', detail: '2 modified', badge: 'DIFF', insertText: 'git://diff' }],
    chats: [{ id: 'sess-123', title: 'Vibe test', cwd: '/repo' }],
    mcp: [{ name: 'filesystem', status: 'connected', toolCount: 5 }],
    models: [{ provider: 'anthropic', id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
  };

  const bare = buildMentionPalette({ query: '', ...sample });
  assert.equal(bare.scope, 'all');
  assert.ok(bare.items.some(i => i.insertText === '@"./src/app.js"'));
  assert.ok(bare.items.some(i => i.isShortcut && i.insertText === '@git:'));
  assert.ok(bare.items.some(i => i.isShortcut && i.insertText === '@chat:'));
  assert.ok(bare.items.some(i => i.isShortcut && i.insertText === '@mcp:'));
  assert.ok(bare.items.some(i => i.isShortcut && i.insertText === '@m:'));

  const mcpOnly = buildMentionPalette({ query: 'mcp:file', ...sample });
  assert.equal(mcpOnly.scope, 'mcp');
  assert.equal(mcpOnly.items.length, 1);
  assert.equal(mcpOnly.items[0].insertText, 'mcp://filesystem');

  const chatOnly = buildMentionPalette({ query: 'chat:vibe', ...sample });
  assert.equal(chatOnly.items[0].insertText, 'session://sess-123');

  const modelOnly = buildMentionPalette({ query: 'm:opus', ...sample });
  assert.equal(modelOnly.items[0].insertText, '^anthropic/claude-opus-5-5');
});
