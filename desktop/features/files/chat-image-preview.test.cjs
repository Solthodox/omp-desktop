const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');
const { test } = require('node:test');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PanelScope } = require('../workspace/panel-scope.cjs');
const { createChatImagePreview } = require('./chat-image-preview.cjs');

async function fixture(fn) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'omp chat image '));
  const root = path.join(temp, 'fixture with spaces');
  try {
    execFileSync('python3', ['-B', 'scripts/make_file_fixture.py', root],
      { cwd: path.resolve(__dirname, '../../..') });
    await fn(root);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function previewFor(root) {
  const panels = new PanelScope({ resolve: async handle =>
    handle === 'selected-chat' ? { status: 'ready', cwd: root } : { status: 'missing' } });
  panels.select('selected-chat');
  return createChatImagePreview(panels);
}

test('image preview returns only validated bytes for the selected chat project', async () => {
  await fixture(async root => {
    const preview = previewFor(path.join(root, 'North project'));
    const result = await preview({ handle: 'selected-chat', relative: './nested/tile.png' });
    assert.equal(result.status, 'ready');
    assert.equal(result.mimeType, 'image/png');
    assert.ok(Buffer.from(result.data, 'base64').subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
    assert.deepEqual(Object.keys(result).sort(), ['data', 'mimeType', 'status']);
    for (const relative of [
      '../outside.png', '/etc/passwd.png', 'nested//tile.png', 'nested/./tile.png',
      'nested/.hidden.png', 'nested\\tile.png', 'https://example.test/tile.png',
      'nested/tile.png?x=1', 'nested/tile.png#fragment', 'nested/guide.txt',
      'nested/' + 'a'.repeat(2049) + '.png',
    ]) {
      assert.equal((await preview({ handle: 'selected-chat', relative })).status, 'error', relative);
    }
    assert.equal((await preview({ handle: 'another-chat', relative: 'nested/tile.png' })).status, 'error');
    assert.equal((await preview({ relative: 'nested/tile.png' })).status, 'error');
  });
});

test('sandbox image preview is confined to regular OMP images in the host temp directory', async t => {
  const tmp = os.tmpdir();
  const names = Array.from({ length: 4 }, () => `omp-image-${randomBytes(8).toString('hex')}.png`);
  const [image, symlink, hardlink, corrupt] = names.map(name => path.join(tmp, name));
  t.after(() => { for (const file of [image, symlink, hardlink, corrupt]) fs.rmSync(file, { force: true }); });
  const png = blobSizedPng();
  const outside = fs.mkdtempSync(path.join(tmp, 'omp-image-test-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideImage = path.join(outside, names[0]);
  fs.writeFileSync(outsideImage, png);
  fs.writeFileSync(image, png, { flag: 'wx' });
  fs.symlinkSync(image, symlink);
  fs.linkSync(image, hardlink);
  fs.writeFileSync(corrupt, 'not an image', { flag: 'wx' });
  const preview = previewFor(tmp);
  const open = (file, handle = 'selected-chat') => preview({ handle, relative: `sandbox:${file}` });
  assert.equal((await open(image)).status, 'error', 'hardlinked originals are refused too');
  assert.equal((await open(hardlink)).status, 'error');
  fs.unlinkSync(hardlink);
  for (const target of [symlink, corrupt, `${tmp}/../${path.basename(tmp)}/${names[0]}`, outsideImage]) {
    assert.equal((await open(target)).status, 'error', target);
  }
  assert.deepEqual(await open(image), { status: 'ready', mimeType: 'image/png', data: png.toString('base64') });
  assert.equal((await open(image, 'stale-chat')).status, 'error');
  fs.unlinkSync(image);
  assert.equal((await open(image)).status, 'error', 'expired temp image');
});

test('image preview refuses symlinks, spoofed extensions, corrupt images and oversized images', async () => {
  await fixture(async root => {
    const cwd = path.join(root, 'North project');
    const preview = previewFor(cwd);
    fs.symlinkSync(path.join(cwd, 'nested/tile.png'), path.join(cwd, 'nested/linked.png'));
    assert.equal((await preview({ handle: 'selected-chat', relative: 'nested/linked.png' })).status, 'error');

    fs.copyFileSync(path.join(cwd, 'nested/tile.png'), path.join(cwd, 'nested/spoof.jpg'));
    assert.equal((await preview({ handle: 'selected-chat', relative: 'nested/spoof.jpg' })).status, 'error');
    fs.writeFileSync(path.join(cwd, 'nested/corrupt.png'), Buffer.from('not an image'));
    assert.equal((await preview({ handle: 'selected-chat', relative: 'nested/corrupt.png' })).status, 'error');

    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
    oversized.write('RIFF', 0, 'ascii');
    oversized.writeUInt32LE(oversized.length - 8, 4);
    oversized.write('WEBP', 8, 'ascii');
    fs.writeFileSync(path.join(cwd, 'nested/oversized.webp'), oversized);
    assert.equal((await preview({ handle: 'selected-chat', relative: 'nested/oversized.webp' })).status, 'error');
  });
});
