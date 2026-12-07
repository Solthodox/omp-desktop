const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { readSessionBranch } = require('./session-branch.cjs');

async function withJournal(records, fn) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-session-branch-'));
  const file = path.join(directory, 'chat.jsonl');
  try {
    await fs.writeFile(file, [
      { type: 'session', version: 3, id: 'chat', cwd: directory, parentSession: path.join(directory, 'parent.jsonl') },
      ...records,
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    return await fn(file, directory);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test('journal projection returns durable active-path ids and keeps an empty branch prefix valid', async () => {
  await withJournal([
    { type: 'message', id: 'user-a', parentId: null, message: { role: 'user', content: 'first' } },
    { type: 'message', id: 'assistant-a', parentId: 'user-a', message: { role: 'assistant', content: 'reply' } },
    { type: 'message', id: 'user-target', parentId: 'assistant-a', activeLeafId: 'user-target',
      message: { role: 'user', content: [{ type: 'text', text: 'edit me' }] } },
    { type: 'message', id: 'off-branch', parentId: 'user-a', activeLeafId: 'user-target',
      message: { role: 'user', content: 'not active' } },
  ], async (file, cwd) => {
    const result = await readSessionBranch(file, { id: 'chat', cwd });
    assert.deepEqual(result.entries.map(entry => entry.entryId), ['user-a', 'assistant-a', 'user-target']);
    assert.deepEqual(result.entries.map(entry => entry.role), ['user', 'assistant', 'user']);
    const beforeTarget = result.entries.slice(0, result.entries.findIndex(entry => entry.entryId === 'user-target'));
    assert.deepEqual(beforeTarget.map(entry => entry.entryId), ['user-a', 'assistant-a']);
  });

  await withJournal([
    { type: 'message', id: 'first-user', parentId: null, activeLeafId: 'first-user',
      message: { role: 'user', content: 'first request' } },
  ], async (file, cwd) => {
    const result = await readSessionBranch(file, { id: 'chat', cwd });
    const firstTurnPrefix = result.entries.slice(0, result.entries.findIndex(entry => entry.entryId === 'first-user'));
    assert.deepEqual(firstTurnPrefix, []);
  });
});
