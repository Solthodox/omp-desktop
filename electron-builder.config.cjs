const { chmod } = require('node:fs/promises');
const path = require('node:path');

module.exports = {
  appId: 'dev.omp.desktop',
  productName: 'OMP Desktop',
  artifactName: 'omp-desktop-${version}-${arch}.${ext}',
  directories: { output: 'dist' },
  files: ['desktop/**/*', '!desktop/test/**/*', '!desktop/features/**/*.test.cjs', '!desktop/features/linux-integration/**/*', '!node_modules/@xterm/**', 'package.json', 'LICENSE'],
  asarUnpack: [
    'desktop/features/autoresearch/*.mjs',
    'desktop/features/autoresearch/*.cjs',
    'desktop/features/sessions/omp-manage.mjs',
    'desktop/features/sessions/omp-restore.mjs',
    'desktop/features/sessions/omp-pin.mjs',
    'desktop/features/chat/interactive/pty-broker.py',
    'desktop/features/chat/interactive/bridge.mjs',
    'desktop/features/chat/interactive/ask-form-bridge.mjs',
    'desktop/features/chat/interactive/async-jobs.cjs',
    'desktop/features/chat/interactive/vibe-state.cjs',
    'desktop/features/chat/interactive/event-projection.cjs',
    'desktop/features/chat/interactive/sideband-frames.cjs',
    'desktop/features/chat/todo-state.cjs',
    'desktop/features/chat/error-text.cjs',
    'desktop/features/chat/advisor-notes.cjs',
    'desktop/features/chat/composer-commands.cjs',
    'desktop/features/chat/composer-mcp.mjs',
    'desktop/features/sessions/authored-skill.cjs',
    'desktop/features/tools/tool-feed.cjs',
    'desktop/features/attachments/image-input.cjs',
    'desktop/features/models/chat-options.cjs',
    'desktop/features/settings/settings-bridge.mjs',
    'desktop/features/settings/live-settings-bridge.mjs',
    'desktop/features/browser/browser-extension.mjs',
    'desktop/features/platform/pinned-dir.cjs',
    'desktop/features/platform/python-runtime.cjs',
    'desktop/features/audit/audit-extension.mjs',
    'desktop/features/audit/audit-schema.cjs',
    'desktop/features/audit/solidity-verify.cjs',
    'desktop/features/audit/web3-tools.cjs',
    'desktop/features/audit/bounty-report.cjs',
    'desktop/features/computer-use/plugin/**/*',
  ],
  mac: {
    target: [
      { target: 'dmg', arch: ['arm64', 'x64'] },
      { target: 'zip', arch: ['arm64', 'x64'] },
    ],
    category: 'public.app-category.developer-tools',
    icon: 'desktop/features/workspace/brand/512x512.png',
    hardenedRuntime: true,
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    // Use Developer ID when CSC_LINK/CSC_NAME is provided; otherwise ad-hoc sign
    // so Apple Silicon can launch the local/CI build without a paid certificate.
    identity: process.env.CSC_LINK || process.env.CSC_NAME ? undefined : '-',
    notarize: Boolean(process.env.APPLE_TEAM_ID),
  },
  dmg: {
    title: 'OMP Desktop ${version}',
  },
  linux: {
    target: ['deb'],
    icon: 'desktop/features/workspace/brand/512x512.png',
    desktop: { entry: { Name: 'OMP desktop' } },
    category: 'Development',
    executableName: 'omp-desktop',
    syncDesktopName: true,
  },
  // electron-builder 26.18.0's Debian defaults, retained when adding python3.
  deb: { maintainer: 'OMP Desktop contributors <Solthodox@users.noreply.github.com>',
    depends: ['libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils',
      'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'python3'] },
  async afterPack(context) {
    if (context.electronPlatformName !== 'linux') return;
    // A Debian install places this file in a root-owned directory. The package
    // must preserve setuid permissions; the unpacked dev tree remains untrusted.
    await chmod(path.join(context.appOutDir, 'chrome-sandbox'), 0o4755);
  },
};
