'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPins, supportsPinnedFs } = require('./pinned-dir.cjs');

const DIR = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const FILE = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-dir-')));
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(root, 'a', 'b', 'leaf.txt'), 'hello');
  return root;
}

test('supported platforms are linux and darwin only', () => {
  assert.equal(supportsPinnedFs('linux'), true);
  assert.equal(supportsPinnedFs('darwin'), true);
  assert.equal(supportsPinnedFs('win32'), false);
});

for (const platform of ['linux', 'darwin']) {
  if (platform === 'linux' && process.platform !== 'linux') continue;

  test(`${platform}: walks a directory chain and reads a child`, () => {
    const root = fixture();
    const pins = createPins({ platform });
    const fd = pins.openChainSync(path.join(root, 'a', 'b'), DIR);
    try {
      assert.equal(fs.readFileSync(pins.child(fd, 'leaf.txt'), 'utf8'), 'hello');
      assert.deepEqual(fs.readdirSync(pins.pathOf(fd)), ['leaf.txt']);
      assert.ok(pins.mountId(fd));
    } finally { pins.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); }
  });

  test(`${platform}: refuses a symlinked component`, () => {
    const root = fixture();
    fs.symlinkSync(path.join(root, 'a'), path.join(root, 'link'));
    const pins = createPins({ platform });
    try {
      assert.throws(() => pins.openChainSync(path.join(root, 'link', 'b'), DIR));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  test(`${platform}: promise handles expose an anchored path`, async () => {
    const root = fixture();
    const pins = createPins({ platform });
    const handle = await pins.open(path.join(root, 'a'), DIR);
    try {
      assert.equal(fs.readFileSync(path.join(pins.handlePath(handle), 'b', 'leaf.txt'), 'utf8'), 'hello');
    } finally { await handle.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('darwin fallback: a directory swapped after open is refused', () => {
  const root = fixture();
  const pins = createPins({ platform: 'darwin' });
  const fd = pins.openChainSync(path.join(root, 'a'), DIR);
  try {
    fs.renameSync(path.join(root, 'a'), path.join(root, 'moved'));
    fs.mkdirSync(path.join(root, 'a'));
    assert.throws(() => pins.child(fd, 'b'), { code: 'EUNSAFE' });
  } finally { pins.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); }
});

test('darwin fallback: a directory replaced by a symlink after open is refused', () => {
  const root = fixture();
  const pins = createPins({ platform: 'darwin' });
  const fd = pins.openChainSync(path.join(root, 'a'), DIR);
  try {
    fs.renameSync(path.join(root, 'a'), path.join(root, 'moved'));
    fs.symlinkSync(path.join(root, 'moved'), path.join(root, 'a'));
    assert.throws(() => pins.pathOf(fd), { code: 'EUNSAFE' });
  } finally { pins.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); }
});

test('darwin fallback: an unregistered descriptor is refused', () => {
  const root = fixture();
  const pins = createPins({ platform: 'darwin' });
  const fd = fs.openSync(path.join(root, 'a', 'b', 'leaf.txt'), FILE);
  try {
    assert.throws(() => pins.pathOf(fd), { code: 'EUNSAFE' });
  } finally { fs.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); }
});

test('darwin fallback: mount identity comes from st_dev', () => {
  const root = fixture();
  const pins = createPins({ platform: 'darwin' });
  const fd = pins.openSync(root, DIR);
  try {
    assert.equal(pins.mountId(fd), `dev:${fs.fstatSync(fd, { bigint: true }).dev}`);
  } finally { pins.closeSync(fd); fs.rmSync(root, { recursive: true, force: true }); }
});
