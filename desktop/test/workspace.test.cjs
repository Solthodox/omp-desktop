const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inspectWorkspace, profileArgs } = require('../workspace.cjs');

async function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp workspace scope '));
  try { return await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function yaml(file, shape) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `composer:\n  shape: ${shape}\n`);
}

function isolatedEnv(root) {
  return { PATH: process.platform === 'win32' ? process.env.SystemRoot : '/usr/bin:/bin',
    HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'roaming'), LOCALAPPDATA: path.join(root, 'local'),
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'),
    TMPDIR: path.join(root, 'tmp'), TEMP: path.join(root, 'tmp'), TMP: path.join(root, 'tmp'),
    OMP_PROFILE: 'alpha', PI_PROFILE: 'beta', PI_TEST_RUNTIME: '1', CI: 'true',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  };
}

test('executes only fixed CLI config commands under the requested cwd and profile', async () => {
  await fixture(async root => {
    const project = path.join(root, 'project with spaces');
    fs.mkdirSync(project);
    const seen = [];
    const cli = path.join(root, 'omp binary');
    const marker = 'do-not-expose-this-secret';
    const result = await inspectWorkspace(cli, {
      cwd: project, profile: { mode: 'named', name: 'beta' },
    }, {
      env: { HOME: root },
      run: async (file, args, options) => {
        seen.push({ file, args, options });
        return { stdout: args.at(-1) === 'path' ? path.join(root, 'agent') + '\n' :
          JSON.stringify({ 'composer.shape': { value: 'box' }, 'theme.dark': { value: 'light' },
            'auth.token': { value: marker }, 'providers.key': { value: marker } }) };
      },
    });
    assert.equal(result.status, 'ready');
    assert.equal(result.composerShape, 'box');
    assert.equal(result.darkTheme, 'light');
    assert.equal(result.profile, 'beta');
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.deepEqual(seen.map(x => x.args), [
      ['--profile', 'beta', 'config', 'path'],
      ['--profile', 'beta', 'config', 'list', '--json'],
    ]);
    assert.ok(seen.every(x => x.file === cli && x.options.cwd === project &&
      x.options.env.HOME === root && x.options.shell === false));
  });
});

test('rejects invalid selections and masks CLI errors from the renderer', async () => {
  await fixture(async root => {
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const cli = path.join(root, 'omp');
    assert.deepEqual(await inspectWorkspace(undefined, { cwd: project }),
      { status: 'error', message: 'Locate an installed OMP CLI first.' });
    for (const name of ['../../other', '--print', 'INVALID', 'end.', 'a'.repeat(65)]) {
      assert.deepEqual(await inspectWorkspace(cli, { cwd: project, profile: { mode: 'named', name } }),
        { status: 'error', message: 'Choose a valid OMP profile name.' });
    }
    assert.deepEqual(profileArgs({ mode: 'default' }), ['--profile', 'default']);
    assert.deepEqual(profileArgs({ mode: 'inherited' }), []);
    assert.deepEqual(await inspectWorkspace(cli, { cwd: 'relative/path' }),
      { status: 'error', message: 'Choose an existing project directory.' });
    assert.deepEqual(await inspectWorkspace(cli, { cwd: path.join(root, 'missing project') }),
      { status: 'error', message: 'Choose an existing project directory.' });
    const failed = await inspectWorkspace(cli, { cwd: project }, {
      run: async () => { throw new Error('private credential and filesystem path'); },
    });
    assert.equal(failed.status, 'error');
    assert.doesNotMatch(failed.message, /private|credential and filesystem path/);
  });
});

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('real installed OMP resolves two projects and inherited, default, named profiles',
  { skip: !omp, timeout: 60000 }, async () => {
    assert.ok(path.isAbsolute(omp), 'set OMP_DESKTOP_TEST_CLI to the installed absolute executable');
    await fixture(async root => {
      const env = isolatedEnv(root);
      const agent = path.join(env.HOME, '.omp', 'agent');
      const alpha = path.join(env.HOME, '.omp', 'profiles', 'alpha', 'agent');
      const beta = path.join(env.HOME, '.omp', 'profiles', 'beta', 'agent');
      yaml(path.join(agent, 'config.yml'), 'rail');
      yaml(path.join(alpha, 'config.yml'), 'box');
      yaml(path.join(beta, 'config.yml'), 'field');
      const first = path.join(root, 'first app');
      const second = path.join(root, 'second app');
      fs.mkdirSync(second);
      yaml(path.join(first, '.omp', 'config.yml'), 'pi');
      const expected = [
        [first, { mode: 'inherited' }, alpha, 'pi'],
        [second, { mode: 'inherited' }, alpha, 'box'],
        [second, { mode: 'default' }, agent, 'rail'],
        [second, { mode: 'named', name: 'beta' }, beta, 'field'],
      ];
      const before = [agent, alpha, beta, path.join(first, '.omp')].map(p => fs.readFileSync(path.join(p, 'config.yml')));
      for (const [cwd, profile, rootDir, shape] of expected) {
        const actual = await inspectWorkspace(omp, { cwd, profile }, { env });
        assert.deepEqual([actual.status, actual.cwd, actual.agentDir, actual.composerShape],
          ['ready', cwd, rootDir, shape], JSON.stringify(actual));
        const args = [...profileArgs(profile), 'config', 'list', '--json'];
        const reference = JSON.parse(execFileSync(omp, args, { cwd, env, encoding: 'utf8', timeout: 12000 }));
        assert.equal(actual.composerShape, reference['composer.shape'].value);
      }
      assert.deepEqual([agent, alpha, beta, path.join(first, '.omp')].map(p => fs.readFileSync(path.join(p, 'config.yml'))), before);
      assert.equal(fs.existsSync(path.join(root, 'desktop-omp-state')), false);
    });
  });
