const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openChildTranscript, readTranscriptPage, projectChildMessages, PAGE_BYTES } = require('./child-transcript.cjs');

const line = (role, text) => JSON.stringify({ type: 'message', message: { role, content: [{ type: 'text', text }] } }) + '\n';

test('only owner-scoped regular child journals expose bounded public transcript pages', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-child-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const journal = path.join(root, 'root.jsonl'), artifacts = path.join(root, 'root');
  fs.mkdirSync(artifacts);
  fs.writeFileSync(journal, line('user', 'parent'));
  const rootSelection = { path: journal, identity: 'verified-root' };
  const child = { id: 'worker-1', sessionFile: path.join(artifacts, 'worker-1.jsonl') };
  const entries = [line('system', 'private system'), line('user', 'delegated private prompt'),
    ...Array.from({ length: 350 }, (_, i) => line('assistant', `PUBLIC-${i}-${'x'.repeat(800)}`))];
  fs.writeFileSync(child.sessionFile, entries.join(''));
  const other = path.join(root, 'other.jsonl');
  fs.writeFileSync(other, line('assistant', 'OUTSIDE-SENTINEL'));
  fs.symlinkSync(other, path.join(artifacts, 'link.jsonl'));
  assert.equal(await openChildTranscript(rootSelection, { id: 'other', sessionFile: other }), null);
  assert.equal(await openChildTranscript(rootSelection, { id: 'link', sessionFile: path.join(artifacts, 'link.jsonl') }), null);
  let opened = await openChildTranscript(rootSelection, child);
  assert.ok(opened && opened.stat.size > PAGE_BYTES);
  try {
    const first = await readTranscriptPage(opened);
    assert.equal(first.status, 'ready');
    assert.equal(first.more, true);
    assert.ok(first.entries.some(entry => entry.text.includes('PUBLIC-')));
    assert.ok(first.entries.every(entry => !entry.text.includes('private') && !entry.text.includes('OUTSIDE')));
    const second = await readTranscriptPage(opened, first.nextByte);
    assert.equal(second.status, 'ready');
    assert.ok(second.nextByte > first.nextByte);
    assert.equal(second.more, false);
  } finally { await opened.handle.close(); }
  const projected = projectChildMessages([{ role: 'assistant', content: [
    { type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: 'Public result' },
  ] }, { role: 'user', content: [{ type: 'text', text: 'private prompt' }] }]);
  assert.deepEqual(projected, [{ role: 'assistant', text: 'Public result' }]);
});
