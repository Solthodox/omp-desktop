const fs = require('node:fs');
const path = require('node:path');

function pinnedCliEnvironment(root, executable, env) {
  if (!path.isAbsolute(root) || !path.isAbsolute(executable) || !fs.statSync(executable).isFile())
    throw new Error('Use an absolute verified installed OMP executable in a disposable fixture.');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  const launcher = path.join(bin, 'omp');
  if (fs.existsSync(launcher)) {
    if (fs.realpathSync(launcher) !== fs.realpathSync(executable)) throw new Error('The fixture CLI selection changed.');
  } else fs.symlinkSync(executable, launcher);
  return { ...env, PATH: `${bin}:${env.PATH}` };
}

module.exports = { pinnedCliEnvironment };
