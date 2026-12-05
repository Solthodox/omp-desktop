const { chmod } = require('node:fs/promises');
const path = require('node:path');

module.exports = {
  appId: 'dev.omp.desktop',
  productName: 'OMP Desktop',
  artifactName: 'omp-desktop-${version}-${arch}.${ext}',
  directories: { output: 'dist' },
  files: ['desktop/**/*', '!desktop/test/**/*', 'package.json', 'LICENSE'],
  linux: {
    target: ['deb'],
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
