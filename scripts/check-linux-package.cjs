const { listPackage } = require('@electron/asar');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function checkListing(list) {
  const helpers = list.split('\n').filter(line => /\/chrome-sandbox\s*$/.test(line));
  assert.equal(helpers.length, 1, 'expected exactly one packaged chrome-sandbox');
  const [mode, owner] = helpers[0].trim().split(/\s+/);
  assert.equal(mode, '-rwsr-xr-x', 'chrome-sandbox must retain setuid mode 4755');
  assert.ok(owner === 'root/root' || owner === '0/0',
    'the installed helper must be owned by root');
}

function currentPackage({ root = path.resolve(__dirname, '..'),
  version = require('../package.json').version, arch = process.arch } = {}) {
  const debArch = { x64: 'amd64', arm64: 'arm64' }[arch];
  assert.ok(debArch, `unsupported Debian architecture: ${arch}`);
  return path.join(root, 'dist', `omp-desktop-${version}-${debArch}.deb`);
}

function inspect(file) {
  const pkg = path.resolve(file);
  assert.ok(fs.statSync(pkg).isFile(), 'expected a Debian archive');
  const field = execFileSync('dpkg-deb', ['--field', pkg, 'Package'], { encoding: 'utf8' }).trim();
  assert.equal(field, 'omp-desktop');
  const listing = execFileSync('dpkg-deb', ['--contents', pkg], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  checkListing(listing);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-deb-inspection-'));
  try {
    execFileSync('dpkg-deb', ['--extract', pkg, temp]);
    const apps = path.join(temp, 'usr/share/applications');
    const entry = fs.readdirSync(apps).find(name => name.endsWith('.desktop'));
    assert.ok(entry, 'package must install an app-menu entry');
    const launcher = fs.readFileSync(path.join(apps, entry), 'utf8');
    assert.match(launcher, /^Exec=.*\/omp-desktop\"?(?:\s|$)/m,
      'app-menu entry must launch the packaged binary');
    assert.doesNotMatch(launcher, /--no-sandbox|--disable-setuid-sandbox/);
    assert.match(launcher, /^Icon=omp-desktop$/m);
    assert.ok(fs.statSync(path.join(temp, 'usr/share/icons/hicolor/512x512/apps/omp-desktop.png')).isFile(),
      'the installed menu icon must resolve in the hicolor theme');
    const asar = path.join(temp, 'opt', 'OMP Desktop', 'resources', 'app.asar');
    const files = listPackage(asar);
    assert.ok(files.includes('/desktop/main.cjs') && files.includes('/desktop/features/workspace/renderer/index.html'),
      'the packaged window must contain its host and renderer');
    assert.ok(files.includes('/desktop/features/sessions/catalog/NOTICE.txt') && files.includes('/desktop/features/sessions/session-history-NOTICE.txt'),
      'the installed metadata and history adapters must ship their upstream MIT notices');
    for (const helper of ['omp-manage.mjs', 'omp-restore.mjs', 'omp-pin.mjs']) {
      assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'sessions', helper)).isFile(),
        `the installed CLI must be able to open ${helper} outside ASAR`);
    }
    assert.ok(!files.some(name => name.endsWith('.test.cjs') || /^\/(?:references|node_modules|sessions|desktop\/test)(?:\/|$)/.test(name)),
      'the package must not include OMP CLI checkout, test fixtures, or a second session store');
    const policy = fs.readFileSync(path.join(temp, 'opt', 'OMP Desktop', 'resources',
      'apparmor-profile'), 'utf8');
    assert.match(policy, /profile "omp-desktop" "\/opt\/OMP Desktop\/omp-desktop"/);
    assert.match(policy, /^\s+userns,/m, 'package must allow the app to create sandbox user namespaces');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    const files = process.argv.slice(2);
    assert.ok(files.length <= 1, 'pass at most one explicit Debian package');
    const target = files[0] || currentPackage();
    if (!fs.existsSync(target)) {
      throw new Error(`Missing ${path.basename(target)}. Run npm run package:linux first.`);
    }
    inspect(target);
    console.log('Debian package: root-owned Chromium helper, AppArmor userns policy and sandboxed app-menu entry verified.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkListing, currentPackage, inspect };
