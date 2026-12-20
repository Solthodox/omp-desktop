const assert = require('node:assert/strict');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { inspectProjectFiles, resolveProjectEntryPath } = require('./project-files.cjs');

async function fixture(fn) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'omp files panel '));
  const root = path.join(temp, 'fixture with spaces');
  const args = ['-B', 'scripts/make_file_fixture.py', root];
  try {
    const before = execFileSync('python3', args, { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8' });
    await fn(root);
    const after = execFileSync('python3', ['-B', 'scripts/make_file_fixture.py', '--baseline', root],
      { cwd: path.resolve(__dirname, '../../..'), encoding: 'utf8' });
    assert.equal(after, before, 'preview did not change fixture bytes');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function input(root, project, action, relative = '') {
  return { cwd: path.join(root, project), action, relative };
}

test('lists nested files in the selected project and previews only its own bytes', async () => {
  await fixture(async root => {
    const north = input(root, 'North project', 'list');
    const first = await inspectProjectFiles(north);
    assert.equal(first.status, 'ready');
    assert.deepEqual(first.entries, [{ name: 'nested', kind: 'directory' }]);
    const nested = await inspectProjectFiles({ ...north, relative: 'nested' });
    assert.deepEqual(nested.entries.map(item => [item.name, item.kind]), [
      ['binary.bin', 'file'], ['escape-link', 'symlink'], ['guide.txt', 'file'], ['tile.png', 'file'],
    ]);
    const northText = await inspectProjectFiles(input(root, 'North project', 'preview', 'nested/guide.txt'));
    const southText = await inspectProjectFiles(input(root, 'South project', 'preview', 'nested/guide.txt'));
    assert.equal(northText.kind, 'text');
    assert.equal(southText.kind, 'text');
    assert.match(northText.text, /NORTH-FILE-MARKER/);
    assert.doesNotMatch(northText.text, /SOUTH-FILE-MARKER/);
    assert.match(southText.text, /SOUTH-FILE-MARKER/);
    assert.match(northText.text, /<script>NOT-EXECUTED<\/script>/);
    const northImage = await inspectProjectFiles(input(root, 'North project', 'preview', 'nested/tile.png'));
    const southImage = await inspectProjectFiles(input(root, 'South project', 'preview', 'nested/tile.png'));
    assert.equal(northImage.mime, 'image/png');
    assert.equal(southImage.kind, 'image');
    const pixels = result => {
      const png = Buffer.from(result.data, 'base64');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2, 1]);
      const length = png.readUInt32BE(33);
      return [...zlib.inflateSync(png.subarray(41, 41 + length)).subarray(1)];
    };
    assert.deepEqual(pixels(northImage), [255, 0, 0, 255, 0, 255, 0, 0]);
    assert.deepEqual(pixels(southImage), [0, 0, 255, 255, 255, 255, 0, 255]);
  });
});

test('refuses escape, symlink, unsupported bytes, disappearance and oversized content', async () => {
  await fixture(async root => {
    const cwd = path.join(root, 'North project');
    for (const relative of ['../outside.txt', '/etc/passwd', 'nested/../../outside.txt', 'nested//guide.txt']) {
      const result = await inspectProjectFiles({ cwd, action: 'preview', relative });
      assert.equal(result.status, 'error');
      assert.match(result.message, /inside the project/);
    }
    const linked = await inspectProjectFiles({ cwd, action: 'preview', relative: 'nested/escape-link' });
    assert.match(linked.message, /Symlinks are not previewed/);
    const binary = await inspectProjectFiles({ cwd, action: 'preview', relative: 'nested/binary.bin' });
    assert.equal(binary.status, 'unsupported');
    assert.match(binary.message, /Binary or non-UTF-8/);
    const missing = await inspectProjectFiles({ cwd, action: 'preview', relative: 'nested/removed.txt' });
    assert.match(missing.message, /no longer exists/);
    const huge = path.join(cwd, 'nested', 'huge.txt');
    fs.writeFileSync(huge, Buffer.alloc(1024 * 1024 + 1, 65));
    const oversized = await inspectProjectFiles({ cwd, action: 'preview', relative: 'nested/huge.txt' });
    assert.equal(oversized.status, 'unsupported');
    assert.match(oversized.message, /1 MiB text/);
    fs.unlinkSync(huge);
    assert.equal(fs.existsSync(path.join(cwd, '.git')), false);
    assert.equal(fs.readFileSync(path.join(root, 'outside.txt'), 'utf8'), 'OUTSIDE-PROJECT-SENTINEL\n');
    const extra = path.join(cwd, 'many');
    fs.mkdirSync(extra);
    for (let n = 0; n < 501; n++) fs.writeFileSync(path.join(extra, `item-${n}`), '');
    const tooMany = await inspectProjectFiles({ cwd, action: 'list', relative: 'many' });
    assert.match(tooMany.message, /too many entries/);
    fs.rmSync(extra, { recursive: true });
  });
});

test('empty directory, lost directory and permission denial remain distinct from successful previews', async () => {
  await fixture(async root => {
    const cwd = path.join(root, 'North project'), folder = path.join(cwd, 'empty');
    const request = { cwd, relative: 'empty', action: 'list' };
    fs.mkdirSync(folder);
    assert.deepEqual(await inspectProjectFiles(request), { status: 'ready', root: fs.realpathSync(cwd), relative: 'empty', entries: [] });
    if (process.getuid?.() !== 0 && process.platform === 'linux') {
      fs.chmodSync(folder, 0);
      try {
        const denied = await inspectProjectFiles(request);
        assert.equal(denied.status, 'error');
        assert.match(denied.message, /permission denied/i);
        assert.ok(!('entries' in denied));
      } finally { fs.chmodSync(folder, 0o700); }
    }
    fs.rmdirSync(folder);
    for (const gone of [request, { cwd: folder, relative: '', action: 'list' }]) {
      const result = await inspectProjectFiles(gone);
      assert.equal(result.status, 'error');
      assert.match(result.message, /no longer exists/);
      assert.ok(!('entries' in result));
    }
  });
});

test('resolveProjectEntryPath resolves verified project files/dirs and refuses traversal or symlinks', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omp-reveal-')));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omp-reveal-out-')));
  try {
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '# hi');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'));

    const fileRes = await resolveProjectEntryPath({ cwd: root, relative: 'docs/guide.md' });
    assert.deepEqual(fileRes, { status: 'ready', fullPath: path.join(root, 'docs', 'guide.md') });

    const absRes = await resolveProjectEntryPath({ cwd: root, relative: path.join(root, 'docs', 'guide.md') });
    assert.deepEqual(absRes, { status: 'ready', fullPath: path.join(root, 'docs', 'guide.md') });

    const dirRes = await resolveProjectEntryPath({ cwd: root, relative: 'docs' });
    assert.deepEqual(dirRes, { status: 'ready', fullPath: path.join(root, 'docs') });

    assert.equal((await resolveProjectEntryPath({ cwd: root, relative: '../secret.txt' })).status, 'error');
    assert.equal((await resolveProjectEntryPath({ cwd: root, relative: path.join(outside, 'secret.txt') })).status, 'error');
    assert.equal((await resolveProjectEntryPath({ cwd: root, relative: 'link.txt' })).status, 'error');
    assert.equal((await resolveProjectEntryPath({ cwd: root, relative: 'missing.txt' })).status, 'error');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('reference lookup returns verified regular files and directories only', async () => {
  const cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omp-file-references-'));
  try {
    await fs.promises.mkdir(path.join(cwd, 'nested'));
    await fs.promises.mkdir(path.join(cwd, '.git'));
    await fs.promises.writeFile(path.join(cwd, '.git', 'config'), 'metadata');
    await fs.promises.writeFile(path.join(cwd, 'nested', 'source.txt'), 'source');
    await fs.promises.symlink('nested/source.txt', path.join(cwd, 'link.txt'));
    assert.deepEqual(await inspectProjectFiles({ cwd, action: 'references',
      relative: ['nested/source.txt', 'nested', 'link.txt', '../outside', '.git/config', 'nested/missing'] }),
    { status: 'ready', files: ['nested/source.txt'], directories: ['nested'] });
  } finally {
    await fs.promises.rm(cwd, { force: true, recursive: true });
  }
});
