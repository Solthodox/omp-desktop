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

const { reportedPatch, tokensFor } = require('./diff-preview.js');
const syntax = require('../files/syntax-preview.js');

test('OMP numbered edits, unified headers and raw source retain prefixes, line breaks and inert markup', () => {
  const raw = 'diff --git a/S.sol b/S.sol\n--- a/S.sol\n+++ b/S.sol\n@@ -2,2 +2,2 @@\n context\n-41|  public x;\n+42|  private y; // <img>\n';
  const p = reportedPatch(raw);
  assert.equal(p.rows.map(r => r.prefix + r.text + r.newline).join(''), raw);
  assert.deepEqual(p.rows.map(r => r.kind), ['meta','meta','meta','hunk','context','remove','add']);
  assert.deepEqual(p.rows.slice(-2).map(r => r.prefix), ['-41|','+42|']);
  for (const [row, side, word] of [[p.rows.at(-1), 'new', 'private'], [p.rows.at(-2), 'old', 'public']]) {
    const tokens = tokensFor(p.groups, 'S.sol', syntax).get(row)[side];
    assert.equal(tokens.map(t => t.text).join(''), row.text);
    assert.ok(tokens.some(t => t.kind === 'keyword' && t.text === word));
  }
  const bare = reportedPatch('-old\n+new');
  assert.deepEqual(bare.rows.map(r=>r.kind), ['remove','add']);
  assert.equal(bare.rows.at(-1).newline, '');
  assert.equal(reportedPatch('+a\n'.repeat(400)).truncated, false);
  assert.equal(reportedPatch('+a\n'.repeat(400)+'\n+hidden\n').truncated, true);
});

test('bounded diff lexer keeps old/new lexical state independent and never carries it across hunks', () => {
  const p = parsePatch('@@ -1,2 +1,2 @@\n-/* open\n+const n = 2;\n context\n@@ -9 +9 @@\n-const one = 1;\n+const two = 2;\n');
  const groups = p.hunks.map(h=>h.lines), colored = tokensFor(groups,'m.js', syntax);
  assert.equal(colored.get(groups[0][2]).old[0].kind, 'comment');
  assert.equal(colored.get(groups[0][2]).new[0].kind, '');
  assert.equal(colored.get(groups[1][0]).old[0].kind, 'keyword');
  assert.equal(tokensFor(groups, 'bad.unknown', syntax), null);
  assert.equal(tokensFor(groups, 'm.js', syntax, true), null);
  const longLine = [[{ kind: 'add', text: 'a'.repeat(4097) }]];
  assert.equal(tokensFor(longLine, 'a.js', syntax), null);
  const noisy = [Array.from({length: 280}, () => ({kind:'add',text:'const a = 0; '.repeat(10)}))];
  assert.equal(tokensFor(noisy, 'a.js', syntax), null);
});
