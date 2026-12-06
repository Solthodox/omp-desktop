const { chmod } = require('node:fs/promises');
const path = require('node:path');

module.exports = {
  appId: 'dev.omp.desktop',
  productName: 'OMP Desktop',
  artifactName: 'omp-desktop-${version}-${arch}.${ext}',
  directories: { output: 'dist' },
  files: ['desktop/**/*', '!desktop/test/**/*', '!desktop/features/**/*.test.cjs', '!desktop/features/linux-integration/**/*', 'package.json', 'LICENSE'],
  asarUnpack: [
    'desktop/features/sessions/omp-manage.mjs',
    'desktop/features/sessions/omp-restore.mjs',
    'desktop/features/sessions/omp-pin.mjs',
  ],
  linux: {
    target: ['deb'],
    icon: 'desktop/features/workspace/brand/512x512.png',
    desktop: { entry: { Name: 'OMP desktop' } },
    category: 'Development',
    executableName: 'omp-desktop',
    syncDesktopName: true,
  },
  deb: { maintainer: 'OMP Desktop contributors <Solthodox@users.noreply.github.com>' },
  async afterPack(context) {
    if (context.electronPlatformName !== 'linux') return;
    // A Debian install places this file in a root-owned directory. The package
    // must preserve setuid permissions; the unpacked dev tree remains untrusted.
    await chmod(path.join(context.appOutDir, 'chrome-sandbox'), 0o4755);
  },
};
