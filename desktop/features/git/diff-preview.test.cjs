const assert = require('node:assert/strict');
const { test } = require('node:test');
const { parsePatch, splitRows, workingLine } = require('./diff-preview.js');

test('unified lines count old and new positions and split groups align replacements', () => {
  const source = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -4,4 +8,3 @@ heading\n keep\n-old1\n-old2\n+new\n end\n\\ No newline at end of file\n';
  const [hunk] = parsePatch(source).hunks;
  assert.deepEqual(hunk.lines.map(row => [row.kind, row.old, row.new]), [
    ['context', 4, 8], ['remove', 5, undefined], ['remove', 6, undefined],
    ['add', undefined, 9], ['context', 7, 10], ['note', undefined, undefined],
  ]);
  assert.deepEqual(splitRows(hunk.lines).map(pair => pair.map(row => row?.text)), [
    ['keep', 'keep'], ['old1', 'new'], ['old2', undefined], ['end', 'end'],
    ['\\ No newline at end of file', '\\ No newline at end of file'],
  ]);
});

test('staged lines map through unstaged inserts and deletes without pointing at removed lines', () => {
  const patch = parsePatch('@@ -4,0 +5,2 @@\n+intro\n+more\n@@ -9,1 +10,0 @@\n-deleted\n');
  assert.deepEqual([4, 5, 8, 9, 10].map(line => workingLine(line, patch)), [4, 7, 10, undefined, 11]);
  assert.equal(workingLine(5, parsePatch('', true)), undefined);
  assert.equal(workingLine(5, parsePatch('Binary files a/a and b/a differ\n')), undefined);
});

test('binary, rename, conflict and limited patches expose safe metadata', () => {
  assert.equal(parsePatch('Binary files a/a and b/a differ\n').binary, true);
  assert.deepEqual(parsePatch('rename from old\nrename to new\n').metadata, ['rename from old', 'rename to new']);
  assert.equal(parsePatch('diff --cc x\n@@@ -1,1 -1,1 +1,1 @@@\n++resolved\n').hunks.length, 0);
  const limited = parsePatch('@@ -0,0 +1,500 @@\n' + '+<em>literal</em>\n'.repeat(500));
  assert.equal(limited.truncated, true);
  assert.equal(limited.hunks[0].lines.length, 399);
  assert.equal(limited.hunks[0].lines[0].text, '<em>literal</em>');
  assert.equal(parsePatch('@@ -0,0 +1 @@\n+' + 'a'.repeat(100000)).hunks[0].lines.length, 0);
});
