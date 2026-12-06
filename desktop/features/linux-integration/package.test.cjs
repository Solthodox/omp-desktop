const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const builder = require('../../../electron-builder.config.cjs');
const { checkListing, currentPackage } = require('../../../scripts/check-linux-package.cjs');

test('Debian build marks only its copied sandbox helper setuid', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp packaging '));
  try {
    const original = path.join(root, 'original');
    const packaged = path.join(root, 'package');
    fs.mkdirSync(packaged);
    fs.writeFileSync(original, 'original', { mode: 0o755 });
    const helper = path.join(packaged, 'chrome-sandbox');
    fs.copyFileSync(original, helper);
    await builder.afterPack({ electronPlatformName: 'linux', appOutDir: packaged });
    assert.equal(fs.statSync(helper).mode & 0o7777, 0o4755);
    assert.equal(fs.statSync(original).mode & 0o7777, 0o755);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Debian smoke rejects an unprivileged or duplicated sandbox helper', () => {
  const good = '-rwsr-xr-x root/root 100 2026-12-05 12:00 ./opt/OMP Desktop/chrome-sandbox\n';
  assert.doesNotThrow(() => checkListing(good));
  assert.doesNotThrow(() => checkListing(good.replace('root/root', '0/0')));
  for (const bad of [good.replace('rws', 'rwx'), good.replace('root/root', 'user/user'),
    good + good, '']) {
    assert.throws(() => checkListing(bad));
  }
});

test('selects only the current package even when an older build remains in dist', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp old and new deb '));
  try {
    const dist = path.join(root, 'dist');
    fs.mkdirSync(dist);
    const old = path.join(dist, 'omp-desktop-0.1.0-amd64.deb');
    const current = path.join(dist, 'omp-desktop-0.2.0-amd64.deb');
    fs.writeFileSync(old, 'old package');
    fs.writeFileSync(current, 'current package');
    assert.equal(currentPackage({ root, version: '0.2.0', arch: 'x64' }), current);
    assert.equal(currentPackage({ root, version: '0.2.0', arch: 'arm64' }),
      path.join(dist, 'omp-desktop-0.2.0-arm64.deb'));
    fs.unlinkSync(current);
    assert.equal(fs.existsSync(currentPackage({ root, version: '0.2.0', arch: 'x64' })), false);
    assert.throws(() => currentPackage({ root, arch: 'unsupported' }), /unsupported Debian architecture/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
