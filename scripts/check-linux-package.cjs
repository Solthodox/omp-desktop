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
  const dependencies = execFileSync('dpkg-deb', ['--field', pkg, 'Depends'], { encoding: 'utf8' }).trim();
  assert.match(dependencies, /(?:^|,\s*)python3(?:\s*\(|,|$)/, 'the package must depend on python3 for its fixed PTY broker');
  for (const name of ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6',
    'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0',
    'xvfb', 'openbox', 'xterm', 'dbus', 'at-spi2-core']) {
    assert.ok(dependencies.split(/,\s*/).some(dependency => dependency.split(/[ (]/, 1)[0] === name),
      `the package must declare the ${name} dependency`);
  }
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
    for (const asset of require('../desktop/features/workspace/design-assets.cjs'))
      assert.ok(files.includes(`/desktop/features/workspace/renderer/${asset}`), `missing desktop style asset: ${asset}`);
    for (const asset of ['vendor/marked.umd.js', 'vendor/marked-LICENSE.txt', 'vendor/NOTICE.txt', 'render-markdown.js'])
      assert.ok(files.includes(`/desktop/features/chat/${asset}`), `missing offline Markdown asset: ${asset}`);
    for (const asset of ['tools/tool-feed.cjs', 'attachments/image-input.cjs'])
      assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop/features', asset)).isFile(),
        `the installed OMP extension must resolve its tool feed dependency: ${asset}`);
    const terminalFiles = [
      '/desktop/features/chat/interactive/terminal.html',
      '/desktop/features/chat/interactive/terminal-preload.cjs',
      '/desktop/features/chat/interactive/terminal-renderer.js',
      '/desktop/features/chat/interactive/vendor/xterm.js',
      '/desktop/features/chat/interactive/vendor/xterm.css',
      '/desktop/features/chat/interactive/vendor/addon-fit.js',
      '/desktop/features/chat/interactive/vendor/xterm-MIT.txt',
      '/desktop/features/chat/interactive/vendor/addon-fit-MIT.txt',
      '/desktop/features/chat/interactive/vendor/NOTICE.txt',
      '/desktop/features/chat/interactive/terminal-surface.cjs',
      '/desktop/features/chat/interactive/pty-transport.cjs',
    ];
    for (const file of terminalFiles) assert.ok(files.includes(file), `terminal asset must be packaged: ${file}`);
    for (const asset of ['secret-editor.cjs', 'secret-preload.cjs', 'secret.html', 'secret.css', 'secret-renderer.js']) {
      assert.ok(files.includes(`/desktop/features/settings/${asset}`),
        `isolated one-setting credential editor must be packaged: ${asset}`);
    }
    for (const asset of ['renderer.js', 'renderer.css']) {
      assert.ok(files.includes(`/desktop/features/computer-use/${asset}`),
        `computer-use feature presenter must be packaged: ${asset}`);
    }
    assert.ok(files.includes('/desktop/features/browser/session-permissions.cjs'),
      'shared browser/codex-dot per-webContents permission dispatcher must be packaged');
    for (const asset of ['preferences.cjs', 'tools.cjs', 'host.cjs', 'workspaces.cjs', 'native-commands.cjs', 'renderer.js', 'renderer.css']) {
      assert.ok(files.includes(`/desktop/features/ai-assistant/${asset}`),
        `ai-assistant feature asset must be packaged: ${asset}`);
    }
    assert.ok(!files.some(f => f.startsWith('/desktop/features/ai-assistant/') && f.endsWith('.test.cjs')),
      'ai-assistant test files must not be packaged');
    for (const asset of ['preferences.cjs', 'dot-url.cjs', 'dot-surface.cjs', 'remote-host.cjs', 'dot-host.cjs', 'renderer.js', 'renderer.css']) {
      assert.ok(files.includes(`/desktop/features/codex-dot/${asset}`),
        `codex-dot feature asset must be packaged: ${asset}`);
    }
    assert.ok(!files.some(f => f.startsWith('/desktop/features/codex-dot/') && f.endsWith('.test.cjs')),
      'codex-dot test files must not be packaged');
    for (const asset of [
      'call-host.cjs', 'ink-host.cjs', 'call-preload.cjs', 'ink-preload.cjs', 'preferences.cjs', 'workspace.css',
      'inline-host.cjs', 'inline-dictation.js',
      'timing.cjs', 'screen-host.cjs', 'screen-observer.mjs', 'screen-share.cjs', 'renderer/media.js',
      'voice-media.cjs', 'gemini-live.cjs', 'delegation.cjs', 'renderer/audio-worklet.js',
      'renderer/index.html', 'renderer/call.js', 'renderer/call.css',
      'renderer/ink.html', 'renderer/ink.js', 'renderer/ink.css',
    ]) {
      assert.ok(files.includes(`/desktop/features/live-assistant/${asset}`),
        `Live assistant asset must be packaged: ${asset}`);
    }
    assert.deepEqual(fs.readdirSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'live-assistant')),
      ['screen-observer.mjs'], 'only the installed OMP screen extension is unpacked');
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'computer-use', 'private-desktop-supervisor.cjs')).isFile(),
      'the private desktop supervisor must ship outside ASAR');
    const computerUsePlugin = path.join(`${asar}.unpacked`, 'desktop', 'features', 'computer-use', 'plugin');
    const computerUseManifest = JSON.parse(fs.readFileSync(path.join(computerUsePlugin, 'package.json'), 'utf8'));
    assert.equal(computerUseManifest.name, 'computer-use-linux');
    assert.equal(computerUseManifest.version, '0.1.0');
    assert.deepEqual(computerUseManifest.omp?.extensions, ['./index.mjs']);
    for (const entry of ['index.mjs', 'desktop.mjs', 'backend.mjs', 'tool.mjs', 'controller.mjs', 'annotation.mjs', 'helper-supervisor.py', 'NOTICE']) {
      assert.ok(fs.statSync(path.join(computerUsePlugin, entry)).isFile(),
        `the self-contained computer-use plugin must ship outside ASAR: ${entry}`);
    }
    for (const entry of ['index.mjs', 'desktop.mjs', 'backend.mjs', 'tool.mjs', 'controller.mjs', 'annotation.mjs']) {
      const source = fs.readFileSync(path.join(computerUsePlugin, entry), 'utf8');
      for (const match of source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
        assert.ok(match[1].startsWith('./') || match[1].startsWith('node:'),
          `computer-use plugin must be self-contained with node builtins only: ${entry} imports ${match[1]}`);
      }
    }
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'chat', 'interactive', 'bridge.mjs')).isFile(),
      'installed OMP must open the plan extension outside ASAR');
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'chat', 'interactive', 'event-projection.cjs')).isFile(),
      'the installed plan extension must resolve its event projector outside ASAR');
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'chat', 'interactive', 'pty-broker.py')).isFile(),
      'the fixed Python PTY broker must ship outside ASAR');
    const unpackedInteractive = fs.readdirSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'chat', 'interactive')).sort();
    assert.deepEqual(unpackedInteractive, ['ask-form-bridge.mjs', 'async-jobs.cjs', 'bridge.mjs', 'event-projection.cjs', 'pty-broker.py', 'sideband-frames.cjs', 'vibe-state.cjs'],
      'only fixed interactive OMP entrypoints may be unpacked');
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'chat', 'todo-state.cjs')).isFile(),
      'the installed interactive extension must resolve todo-state.cjs outside ASAR');
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'chat', 'error-text.cjs')).isFile(),
      'the installed interactive extension must resolve error-text.cjs outside ASAR');
    for (const helper of ['settings-bridge.mjs', 'live-settings-bridge.mjs', 'codex-dictation-extension.mjs']) {
      assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'settings', helper)).isFile(),
        `the installed settings adapter must open ${helper} outside ASAR`);
    }
    assert.ok(files.includes('/desktop/features/settings/settings-manifest.json'),
      'the settings classification manifest must ship beside its host and cold helper');
    const unpackedSettings = fs.readdirSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'settings')).sort();
    assert.deepEqual(unpackedSettings, ['codex-dictation-extension.mjs', 'codex-provider.cjs', 'dictation-provider.cjs', 'live-settings-bridge.mjs', 'settings-bridge.mjs'],
      'only the fixed settings extension entrypoints may be unpacked');
    assert.ok(fs.statSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'providers', 'providers-bridge.mjs')).isFile(),
      'the installed providers auth bridge must open outside ASAR');
    assert.deepEqual(fs.readdirSync(path.join(`${asar}.unpacked`, 'desktop', 'features', 'providers')),
      ['providers-bridge.mjs'], 'only the fixed providers auth bridge may be unpacked');
    assert.ok(!files.some(name => name.startsWith('/node_modules/@xterm/')), 'do not package unrestricted xterm dependencies');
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
