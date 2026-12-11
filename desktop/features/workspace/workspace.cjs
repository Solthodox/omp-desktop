const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const runFile = promisify(execFile);

function profileArgs(selection) {
  if (!selection || selection.mode === 'inherited') return [];
  if (selection.mode === 'default') return ['--profile', 'default'];
  if (selection.mode === 'named' && typeof selection.name === 'string' &&
      /^[a-z0-9][a-z0-9._-]{0,63}$/.test(selection.name) && !selection.name.endsWith('.')) {
    return ['--profile', selection.name];
  }
  throw new Error('Choose a valid OMP profile name.');
}

async function inspectWorkspace(executable, selection, { env = process.env, run = runFile } = {}) {
  try {
    if (typeof executable !== 'string' || !path.isAbsolute(executable)) {
      throw new Error('Locate an installed OMP CLI first.');
    }
    if (!selection || typeof selection.cwd !== 'string' || !path.isAbsolute(selection.cwd)) {
      throw new Error('Choose an existing project directory.');
    }
    let cwd;
    try { cwd = await fs.realpath(selection.cwd); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        throw new Error('Choose an existing project directory.');
      }
      throw error;
    }
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error('Choose an existing project directory.');
    const prefix = profileArgs(selection.profile);
    const execute = async (args) => {
      const { stdout } = await run(executable, [...prefix, 'config', ...args], {
        cwd, env, shell: false, windowsHide: true, timeout: 12000, maxBuffer: 1024 * 1024,
      });
      return stdout;
    };
    // Explicitly requested inspection goes through OMP. OMP owns any legacy config migration.
    const agentDir = (await execute(['path'])).trim();
    if (!path.isAbsolute(agentDir)) throw new Error('OMP returned an invalid config path.');
    const settings = JSON.parse(await execute(['list', '--json']));
    const safeSetting = (key) => {
      const item = settings[key];
      return item && !item.redacted && typeof item.value === 'string' ? item.value : null;
    };
    const safeBool = (key) => {
      const item = settings[key];
      return item && !item.redacted && typeof item.value === 'boolean' ? item.value : false;
    };
    return {
      status: 'ready', cwd, agentDir,
      profile: selection.profile?.mode === 'named' ? selection.profile.name :
        selection.profile?.mode === 'default' ? 'default' : 'inherited from CLI environment',
      composerShape: safeSetting('composer.shape'),
      darkTheme: safeSetting('theme.dark'),
      advisorEnabled: safeBool('advisor.enabled'),
    };
  } catch (error) {
    if (error.message === 'Locate an installed OMP CLI first.' ||
        error.message === 'Choose an existing project directory.' ||
        error.message === 'Choose a valid OMP profile name.') {
      return { status: 'error', message: error.message };
    }
    // Never include CLI stderr, settings output, environment or raw paths in renderer errors.
    return { status: 'error', message: 'OMP could not inspect this project and profile. Check the CLI configuration.' };
  }
}

module.exports = { inspectWorkspace, profileArgs };
