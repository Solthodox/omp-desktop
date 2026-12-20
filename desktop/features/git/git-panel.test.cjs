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
    assert.deepEqual(first.summary, { project: 'Primary project', branch: 'main', changedFiles: 4, additions: 2, deletions: 3 });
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

test('review reports rename and line counts and translates file opens into the selected project', async () => {
  await fixture(async (_root, corpus) => {
    const cwd = path.join(corpus, 'Primary project');
    const review = await inspectGit({ cwd, file: 'split hunks.txt', review: true });
    assert.equal(review.projectRelative, 'split hunks.txt');
    assert.deepEqual(review.oversized, { staged: false, unstaged: false });
    const row = review.files.find(file => file.path === 'split hunks.txt');
    assert.equal(row.additions, 2);
    assert.equal(row.deletions, 2);
    assert.equal((await inspectGit({ cwd, file: 'new-name.txt', review: true })).projectRelative, 'new-name.txt');
    assert.equal((await inspectGit({ cwd, file: 'removed.txt', review: true })).projectRelative, undefined);
    assert.equal((await inspectGit({ cwd, file: 'untracked.txt', review: true })).projectRelative, 'untracked.txt');
    const nested = path.join(cwd, 'nested');
    fs.mkdirSync(nested);
    assert.equal((await inspectGit({ cwd: nested, file: 'split hunks.txt', review: true })).projectRelative, undefined);
    fs.writeFileSync(path.join(cwd, 'large.txt'), 'long line\n'.repeat(225000));
    execFileSync('git', ['add', 'large.txt'], { cwd });
    const large = await inspectGit({ cwd, file: 'large.txt', review: true });
    assert.equal(large.status, 'ready');
    assert.equal(large.oversized.staged, true);
    assert.equal(large.staged, null);
    assert.equal(large.projectRelative, 'large.txt');
  });
});

test('binary and unmerged entries remain inspectable without changing the index', async () => {
  await fixture(async (_root, corpus) => {
    const cwd = path.join(corpus, 'Primary project');
    const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    const binary = 'opaque.bin', conflict = 'conflict.txt';
    fs.writeFileSync(path.join(cwd, binary), Buffer.from([0, 1, 2, 3]));
    git('add', '--', binary);
    const original = git('hash-object', '-w', '--stdin');
    const other = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: 'other\n' });
    const indexInfo = '100644 ' + original.toString().trim() + ' 2\t' + conflict + '\n' +
      '100644 ' + other.toString().trim() + ' 3\t' + conflict + '\n';
    execFileSync('git', ['update-index', '--index-info'], { cwd, input: indexInfo });
    fs.writeFileSync(path.join(cwd, conflict), 'working conflict text\n');
    const indexPath = git('rev-parse', '--git-path', 'index').toString().trim();
    const before = fs.readFileSync(path.resolve(cwd, indexPath));
    const opaque = await inspectGit({ cwd, file: binary, review: true });
    assert.equal(opaque.status, 'ready');
    assert.match(opaque.staged, /Binary files/);
    assert.equal(opaque.files.find(entry => entry.path === binary).additions, undefined);
    const unmerged = await inspectGit({ cwd, file: conflict, review: true });
    assert.equal(unmerged.status, 'ready');
    assert.deepEqual([unmerged.files.find(entry => entry.path === conflict).index,
      unmerged.files.find(entry => entry.path === conflict).worktree], ['A', 'A']);
    assert.equal(unmerged.projectRelative, conflict);
    assert.deepEqual(fs.readFileSync(path.resolve(cwd, indexPath)), before);
    assert.equal(fs.readFileSync(path.join(cwd, conflict), 'utf8'), 'working conflict text\n');
  });
});
