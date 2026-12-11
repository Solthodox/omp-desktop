'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadLoginShellEnv, parseSentinelEnv, mergeShellEnv } = require('./shell-env.cjs');

test('parseSentinelEnv extracts only the delimited env -0 block', () => {
  const out = 'banner noise\n__S__PATH=/opt/homebrew/bin:/usr/bin\0LANG=en_US.UTF-8\0SECRET=abc\0__E__trailing';
  assert.deepEqual(parseSentinelEnv(out, '__S__', '__E__'), {
    PATH: '/opt/homebrew/bin:/usr/bin',
    LANG: 'en_US.UTF-8',
    SECRET: 'abc',
  });
  assert.equal(parseSentinelEnv('no markers', '__S__', '__E__'), null);
});

test('mergeShellEnv merges PATH and missing locale keys only, ignoring secrets', () => {
  const env = { PATH: '/usr/bin:/bin', LANG: 'es_ES.UTF-8' };
  const changed = mergeShellEnv(env, {
    PATH: '/opt/homebrew/bin:/usr/bin',
    LANG: 'en_US.UTF-8',
    LC_CTYPE: 'UTF-8',
    OPENAI_API_KEY: 'sk-do-not-copy',
  });
  assert.equal(changed, true);
  assert.equal(env.PATH, '/opt/homebrew/bin:/usr/bin:/bin');
  assert.equal(env.LANG, 'es_ES.UTF-8');
  assert.equal(env.LC_CTYPE, 'UTF-8');
  assert.equal(env.OPENAI_API_KEY, undefined);
});

test('loadLoginShellEnv is a no-op outside darwin, when opted out, or inside a terminal', async () => {
  let called = false;
  const run = async () => { called = true; return { stdout: '' }; };
  assert.equal(await loadLoginShellEnv({ platform: 'linux', env: {}, run }), false);
  assert.equal(await loadLoginShellEnv({ platform: 'darwin', env: { OMP_DESKTOP_SKIP_SHELL_ENV: '1' }, run }), false);
  assert.equal(await loadLoginShellEnv({ platform: 'darwin', env: { TERM_PROGRAM: 'Apple_Terminal' }, run }), false);
  assert.equal(called, false);
});

test('loadLoginShellEnv invokes login shell on darwin Finder launch and merges PATH', async () => {
  const env = { HOME: '/Users/alice', SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' };
  const run = async (shell, args) => {
    assert.equal(shell, '/bin/zsh');
    assert.equal(args[0], '-ilc');
    const markers = [...args[1].matchAll(/__OMP_ENV_(?:START|END)_[a-f0-9]+__/g)].map(m => m[0]);
    assert.equal(markers.length, 2);
    return { stdout: `motd\n${markers[0]}PATH=/opt/homebrew/bin:/Users/alice/.local/bin:/usr/bin\0LC_ALL=en_US.UTF-8\0${markers[1]}` };
  };
  const changed = await loadLoginShellEnv({ platform: 'darwin', env, run });
  assert.equal(changed, true);
  assert.equal(env.PATH, '/opt/homebrew/bin:/Users/alice/.local/bin:/usr/bin:/bin');
  assert.equal(env.LC_ALL, 'en_US.UTF-8');
});

test('loadLoginShellEnv falls back silently when the shell fails or times out', async () => {
  const env = { HOME: '/Users/alice', SHELL: '/bin/zsh', PATH: '/usr/bin:/bin' };
  const changed = await loadLoginShellEnv({
    platform: 'darwin',
    env,
    run: async () => { throw new Error('ETIMEDOUT'); },
  });
  assert.equal(changed, false);
  assert.equal(env.PATH, '/usr/bin:/bin');
});
