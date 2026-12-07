const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inspectGit, parseStatus } = require('./git-panel.cjs');

async function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp git panel '));
  try {
    const corpus = path.join(root, 'corpus with spaces');
    execFileSync('python3', ['-B', 'scripts/make_git_fixture.py', corpus], {
      cwd: path.resolve(__dirname, '../../..'), stdio: 'pipe', timeout: 15000,
    });
    return await fn(root, corpus);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('Git porcelain -z preserves rename pairs and filenames with whitespace', () => {
  assert.deepEqual(parseStatus('R  new name.txt\0old name.txt\0?? untracked.txt\0'), [
    { path: 'new name.txt', previousPath: 'old name.txt', index: 'R', worktree: ' ' },
    { path: 'untracked.txt', index: '?', worktree: '?' },
  ]);
});

test('read-only panel compares staged and unstaged changes in independent worktrees', async () => {
  await fixture(async (_root, corpus) => {
    const primary = path.join(corpus, 'Primary project');
    const linked = path.join(corpus, 'Linked project');
    const plain = path.join(corpus, 'Plain project');
    const nested = path.join(primary, 'empty subdirectory');
    fs.mkdirSync(nested);
    const before = [
      execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z'], { cwd: primary }),
      execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z'], { cwd: linked }),
    ];
    const first = await inspectGit({ cwd: nested });
    assert.equal(first.cwd, nested, 'the selected chat cwd is not the worktree root');
    assert.equal(first.status, 'ready');
    assert.equal(first.root, primary);
    assert.deepEqual(first.summary, { project: 'Primary project', branch: 'main', changedFiles: 4 });
    assert.deepEqual(new Set(first.files.map(file => file.path)),
      new Set(['split hunks.txt', 'new-name.txt', 'removed.txt', 'untracked.txt']));
    assert.equal(first.files.find(file => file.path === 'new-name.txt').previousPath, 'old-name.txt');
    assert.deepEqual(first.files.find(file => file.path === 'split hunks.txt'),
      { path: 'split hunks.txt', index: 'M', worktree: 'M' });
    const diff = await inspectGit({ cwd: nested, file: 'split hunks.txt' });
    assert.match(diff.staged, /\+index: selected/);
    assert.doesNotMatch(diff.staged, /\+working: pending/);
    assert.match(diff.unstaged, /\+working: pending/);
    assert.doesNotMatch(diff.unstaged, /\+index: selected/);
    const renamed = await inspectGit({ cwd: nested, file: 'new-name.txt' });
    assert.match(renamed.staged, /^rename from old-name\.txt\nrename to new-name\.txt$/m);
    assert.equal(renamed.unstaged, '');
    const other = await inspectGit({ cwd: linked });
    assert.deepEqual(other.files.map(file => file.path), ['linked-only.txt']);
    assert.equal(other.root, linked);
    assert.equal((await inspectGit({ cwd: plain })).status, 'not-repository');
    assert.deepEqual(await inspectGit({ cwd: path.join(corpus, 'missing') }),
      { status: 'error', message: 'Could not read Git changes. Check the project path and Git installation.' });
    assert.match((await inspectGit({ cwd: primary, file: 'not-in-status.txt' })).message, /no longer/);
    assert.deepEqual(
      execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z'], { cwd: primary }), before[0]);
    assert.deepEqual(
      execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z'], { cwd: linked }), before[1]);
    assert.equal(fs.existsSync(path.join(plain, '.git')), false);
  });
});

test('a filename containing Git pathspec magic selects only its own diff', async () => {
  await fixture(async (_root, corpus) => {
    const cwd = path.join(corpus, 'Primary project');
    const name = '[ab].panel', decoy = 'a.panel';
    fs.writeFileSync(path.join(cwd, name), 'staged literal path\n');
    fs.writeFileSync(path.join(cwd, decoy), 'unrelated staged content\n');
    execFileSync('git', ['--literal-pathspecs', 'add', '--', name, decoy], { cwd });
    fs.appendFileSync(path.join(cwd, name), 'unstaged literal path\n');
    fs.appendFileSync(path.join(cwd, decoy), 'unrelated unstaged content\n');
    const diff = await inspectGit({ cwd, file: name });
    assert.equal(diff.status, 'ready', diff.message);
    assert.match(diff.staged, /^\+staged literal path$/m);
    assert.match(diff.unstaged, /^\+unstaged literal path$/m);
    for (const patch of [diff.staged, diff.unstaged]) assert.doesNotMatch(patch, /unrelated/);
  });
});
