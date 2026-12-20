'use strict';

const { listPackage } = require('@electron/asar');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MACHO_MAGICS = new Set([
  0xfeedfacf, // MH_MAGIC_64 (little-endian)
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC (universal)
  0xbebafeca, // FAT_CIGAM
]);

function readPlistString(plistText, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = plistText.match(new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`));
  return match ? match[1] : null;
}

function inspectAppBundle(appPath, { expectedVersion = require('../package.json').version } = {}) {
  const bundle = path.resolve(appPath);
  assert.ok(fs.statSync(bundle).isDirectory(), `expected a macOS .app bundle at ${bundle}`);

  const contents = path.join(bundle, 'Contents');
  const plistPath = path.join(contents, 'Info.plist');
  assert.ok(fs.statSync(plistPath).isFile(), 'bundle must contain Contents/Info.plist');
  const plist = fs.readFileSync(plistPath, 'utf8');
  assert.equal(readPlistString(plist, 'CFBundleIdentifier'), 'dev.omp.desktop',
    'CFBundleIdentifier must be dev.omp.desktop');
  assert.equal(readPlistString(plist, 'CFBundleShortVersionString'), expectedVersion,
    `CFBundleShortVersionString must match package.json (${expectedVersion})`);
  const executableName = readPlistString(plist, 'CFBundleExecutable');
  assert.ok(executableName, 'CFBundleExecutable must be declared');

  const binaryPath = path.join(contents, 'MacOS', executableName);
  assert.ok(fs.statSync(binaryPath).isFile(), `missing macOS executable ${executableName}`);
  const header = Buffer.alloc(4);
  const fd = fs.openSync(binaryPath, 'r');
  try { fs.readSync(fd, header, 0, 4, 0); } finally { fs.closeSync(fd); }
  const magic = header.readUInt32BE(0);
  assert.ok(MACHO_MAGICS.has(magic), `expected Mach-O executable magic, got 0x${magic.toString(16)}`);

  const resources = path.join(contents, 'Resources');
  const asar = path.join(resources, 'app.asar');
  const unpacked = `${asar}.unpacked`;
  const files = listPackage(asar);

  assert.ok(files.includes('/desktop/main.cjs') && files.includes('/desktop/features/workspace/renderer/index.html'),
    'the packaged macOS bundle must contain its host and renderer');
  for (const asset of [
    'desktop/preload.cjs',
    'desktop/features/workspace/renderer/app.js',
    'desktop/features/platform/shell-env.cjs',
    'desktop/features/computer-use/host.cjs',
    'desktop/features/computer-use/preferences.cjs',
  ]) {
    assert.ok(files.includes(`/${asset}`), `the packaged macOS bundle must contain ${asset}`);
  }
  for (const asset of ['vendor/marked.umd.js', 'vendor/marked-LICENSE.txt', 'vendor/NOTICE.txt', 'render-markdown.js']) {
    assert.ok(files.includes(`/desktop/features/chat/${asset}`), `missing offline Markdown asset: ${asset}`);
  }
  for (const asset of [
    'tools/tool-feed.cjs',
    'attachments/image-input.cjs',
    'platform/pinned-dir.cjs',
    'platform/python-runtime.cjs',
    'browser/browser-extension.mjs',
    'chat/composer-commands.cjs',
    'chat/composer-mcp.mjs',
    'autoresearch/control.mjs',
    'autoresearch/host.cjs',
    'autoresearch/read-bridge.mjs',
    'audit/audit-extension.mjs',
    'audit/audit-schema.cjs',
    'audit/solidity-verify.cjs',
    'audit/web3-tools.cjs',
    'audit/bounty-report.cjs',
    'sessions/omp-manage.mjs',
    'sessions/omp-restore.mjs',
    'sessions/omp-pin.mjs',
    'chat/todo-state.cjs',
    'chat/error-text.cjs',
    'chat/interactive/bridge.mjs',
    'chat/interactive/event-projection.cjs',
    'chat/interactive/pty-broker.py',
    'chat/interactive/vibe-state.cjs',
    'settings/settings-bridge.mjs',
    'settings/live-settings-bridge.mjs',
  ]) {
    assert.ok(fs.statSync(path.join(unpacked, 'desktop', 'features', asset)).isFile(),
      `missing unpacked runtime dependency: ${asset}`);
  }

  const unpackedInteractive = fs.readdirSync(path.join(unpacked, 'desktop', 'features', 'chat', 'interactive')).sort();
  assert.deepEqual(unpackedInteractive, [
    'ask-form-bridge.mjs',
    'async-jobs.cjs',
    'bridge.mjs',
    'event-projection.cjs',
    'pty-broker.py',
    'sideband-frames.cjs',
    'vibe-state.cjs',
  ], 'only fixed interactive OMP entrypoints may be unpacked');

  assert.ok(!files.some(name => name.startsWith('/desktop/features/linux-integration/')),
    'macOS bundle must not include linux-integration');
  assert.ok(!files.some(name => name.startsWith('/node_modules/@xterm/')),
    'do not package unrestricted xterm dependencies');
  assert.ok(!files.some(name => name.endsWith('.test.cjs') || /^\/(?:references|node_modules|sessions|desktop\/test)(?:\/|$)/.test(name)),
    'the package must not include OMP CLI checkout, test fixtures, or a second session store');
}

function discoverBundles(root = path.resolve(__dirname, '..')) {
  const dist = path.join(root, 'dist');
  if (!fs.existsSync(dist)) return [];
  const bundles = [];
  for (const entry of fs.readdirSync(dist, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^mac(?:-arm64|-x64|-universal)?$/.test(entry.name)) continue;
    const candidate = path.join(dist, entry.name, 'OMP Desktop.app');
    if (fs.existsSync(candidate)) bundles.push(candidate);
  }
  return bundles.sort();
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const targets = args.length ? args : discoverBundles();
    if (!targets.length) {
      throw new Error('No macOS .app bundles found in dist/mac*. Run npm run package:mac-dir or npm run package:mac first.');
    }
    for (const target of targets) {
      inspectAppBundle(target);
      console.log(`macOS bundle check passed: ${path.relative(process.cwd(), target)}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { inspectAppBundle, discoverBundles, readPlistString };
