'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createLlamaManager, parseList, parseStatus, candidateRoots } = require('./llama-manager.cjs');

const LIST_OUTPUT = [
  'MODEL     ALIAS                            PORT    CTX    FILE',
  'qwen3     qwen3-4b-kimi                    8080    114688 models/qwen3-4b-kimi/qwen3-4b-thinking-2507.Q4_K_M.gguf',
  'heretic   qwen2.5-1.5b-heretic             8081    32768  models/qwen2.5-1.5b-heretic/Qwen2.5-1.5B-Instruct-heretic-Q5_K_M.gguf',
  'r1        deepseek-r1-8b-abliterated       8082    131072 models/deepseek-r1-8b-abliterated/DeepSeek-R1-Distill-Qwen-8B-Abliterated.Q4_K_M.gguf',
].join('\n');

async function fixtureRoot(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'omp-llama-manager-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await fsp.mkdir(path.join(root, 'bin'), { recursive: true });
  const bin = path.join(root, 'bin', 'llm');
  await fsp.writeFile(bin, '#!/bin/sh\nexit 0\n');
  await fsp.chmod(bin, 0o755);
  return root;
}

function statusOutput(entries) {
  return entries.map(({ key, state, pid, port }) => {
    if (state === 'stopped') return `${key}: stopped`;
    if (state === 'starting') return `${key}: starting/loading (pid ${pid}) http://127.0.0.1:${port}/v1`;
    return `${key}: running (pid ${pid}) http://127.0.0.1:${port}/v1 [healthy]`;
  }).join('\n');
}

test('parseList reads aliases, ports, contexts and rejects malformed rows', () => {
  const models = parseList(`${LIST_OUTPUT}\nbad row\nqwen3 bad 8080 1 x\n`);
  assert.deepEqual(models.map(model => [model.key, model.alias, model.port, model.contextWindow]), [
    ['qwen3', 'qwen3-4b-kimi', 8080, 114688],
    ['heretic', 'qwen2.5-1.5b-heretic', 8081, 32768],
    ['r1', 'deepseek-r1-8b-abliterated', 8082, 131072],
  ]);
  assert.equal(models[0].modelFile, 'qwen3-4b-thinking-2507.Q4_K_M.gguf');
});

test('parseStatus distinguishes healthy, loading and stopped servers', () => {
  const states = parseStatus(statusOutput([
    { key: 'qwen3', state: 'running', pid: 10, port: 8080 },
    { key: 'heretic', state: 'starting', pid: 11, port: 8081 },
    { key: 'r1', state: 'stopped' },
  ]));
  assert.equal(states.get('qwen3').healthy, true);
  assert.equal(states.get('heretic').state, 'starting');
  assert.equal(states.get('r1').state, 'stopped');
});

test('candidateRoots prioritizes an explicit override and includes Documents local-llm', () => {
  const roots = candidateRoots({ OMP_DESKTOP_LLAMA_ROOT: '/tmp/custom-llama' }, '/home/tester');
  assert.equal(roots[0], path.resolve('/tmp/custom-llama'));
  assert.ok(roots.includes('/home/tester/Documentos/local-llm'));
  assert.equal(new Set(roots).size, roots.length);
});

test('snapshot combines list and live status and does not expose a cache across refresh', async t => {
  const root = await fixtureRoot(t);
  let status = statusOutput([{ key: 'qwen3', state: 'stopped' }, { key: 'heretic', state: 'stopped' }]);
  const calls = [];
  const manager = createLlamaManager({
    root, listTtl: 60000,
    exec: async (_file, args) => {
      calls.push(args);
      if (args[0] === 'list') return { stdout: LIST_OUTPUT, stderr: '' };
      if (args[0] === 'status') return { stdout: status, stderr: '' };
      throw new Error(`unexpected ${args.join(' ')}`);
    },
  });
  const first = await manager.snapshot();
  assert.equal(first.status, 'ready');
  assert.equal(first.models.length, 3);
  assert.deepEqual(first.active, []);
  assert.equal(first.models[0].state, 'stopped');

  status = statusOutput([{ key: 'heretic', state: 'running', pid: 42, port: 8081 }]);
  const second = await manager.snapshot();
  assert.deepEqual(second.active, ['heretic']);
  assert.equal(second.models[1].healthy, true);
  assert.equal(second.models[1].url, 'http://127.0.0.1:8081/v1');

  await manager.refresh();
  assert.equal(calls.filter(args => args[0] === 'list').length, 2);
});

test('start refuses a second model unless replace is requested, then stops the old one first', async t => {
  const root = await fixtureRoot(t);
  const calls = [];
  let running = 'qwen3';
  const manager = createLlamaManager({
    root, timeouts: { poll: 1, wait: 200 }, delay: async () => {},
    exec: async (_file, args) => {
      calls.push([...args]);
      if (args[0] === 'list') return { stdout: LIST_OUTPUT, stderr: '' };
      if (args[0] === 'status') {
        return {
          stdout: statusOutput([
            { key: 'qwen3', state: running === 'qwen3' ? 'running' : 'stopped', pid: 10, port: 8080 },
            { key: 'heretic', state: running === 'heretic' ? 'running' : 'stopped', pid: 11, port: 8081 },
            { key: 'r1', state: 'stopped' },
          ]), stderr: '',
        };
      }
      if (args[0] === 'stop') {
        calls.push(['stopped-when', running]);
        running = null;
        return { stdout: `stopped ${args[1]}`, stderr: '' };
      }
      if (args[0] === 'start') {
        assert.equal(running, null);
        running = args[1];
        return { stdout: `started ${args[1]}`, stderr: '' };
      }
      throw new Error(`unexpected ${args.join(' ')}`);
    },
  });

  const refused = await manager.start('heretic');
  assert.equal(refused.status, 'unavailable');
  assert.match(refused.message, /qwen3-4b-kimi is already serving/);
  assert.equal(calls.some(args => args[0] === 'start'), false);

  const replaced = await manager.start('heretic', { replace: true });
  assert.equal(replaced.status, 'ready');
  assert.deepEqual(calls.filter(args => args[0] === 'stop'), [['stop', 'qwen3']]);
  assert.deepEqual(calls.filter(args => args[0] === 'start'), [['start', 'heretic']]);
  assert.deepEqual(replaced.snapshot.active, ['heretic']);

  const already = await manager.start('heretic');
  assert.equal(already.status, 'ready');
  assert.equal(already.already, true);
});

test('stop and start reject unknown keys and report command failures without control codes', async t => {
  const root = await fixtureRoot(t);
  const manager = createLlamaManager({
    root, timeouts: { poll: 1, wait: 5 }, delay: async () => {},
    exec: async (_file, args) => {
      if (args[0] === 'list') return { stdout: LIST_OUTPUT, stderr: '' };
      if (args[0] === 'status') return { stdout: statusOutput([{ key: 'qwen3', state: 'stopped' }, { key: 'heretic', state: 'stopped' }, { key: 'r1', state: 'stopped' }]), stderr: '' };
      if (args[0] === 'start') {
        const error = new Error('failed');
        error.stderr = '\u001b[31mnot enough memory\u001b[0m';
        throw error;
      }
      if (args[0] === 'stop') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    },
  });
  const invalid = await manager.start('--all');
  assert.equal(invalid.status, 'unavailable');
  assert.equal(invalid.message, 'Unknown local llama model.');
  const failure = await manager.start('r1');
  assert.equal(failure.status, 'error');
  assert.equal(failure.message, 'not enough memory');
  const stopped = await manager.stop('qwen3');
  assert.equal(stopped.status, 'ready');
});

test('unavailable setups fail closed without running a command', async () => {
  const manager = createLlamaManager({
    root: '/nonexistent/omp-llama-root',
    statImpl: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    exec: async () => { throw new Error('must not execute'); },
  });
  const status = await manager.snapshot();
  assert.equal(status.available, false);
  assert.match(status.message, /No local llama\.cpp setup/);
  const started = await manager.start('qwen3');
  assert.equal(started.available, false);
});

test('readStatus coalesces concurrent calls, sees subsequent external changes, recovers from failure, and does not stall refresh/start/stop', async t => {
  const root = await fixtureRoot(t);
  let statusCalls = 0;
  let running = null;
  let failNextStatus = false;
  let releaseGate = null;
  const manager = createLlamaManager({
    root, timeouts: { poll: 1, wait: 200 }, delay: async () => {},
    exec: async (_file, args) => {
      if (args[0] === 'list') return { stdout: LIST_OUTPUT, stderr: '' };
      if (args[0] === 'status') {
        statusCalls++;
        if (releaseGate) {
          const wait = releaseGate;
          releaseGate = null;
          await wait;
        }
        if (failNextStatus) {
          failNextStatus = false;
          throw new Error('transient status error');
        }
        return {
          stdout: statusOutput([
            { key: 'qwen3', state: running === 'qwen3' ? 'running' : 'stopped', pid: 42, port: 8080 },
            { key: 'heretic', state: 'stopped' },
            { key: 'r1', state: 'stopped' },
          ]), stderr: '',
        };
      }
      if (args[0] === 'start') { running = args[1]; return { stdout: 'started', stderr: '' }; }
      if (args[0] === 'stop') { running = null; return { stdout: 'stopped', stderr: '' }; }
      throw new Error(`unexpected ${args.join(' ')}`);
    },
  });

  // Simultaneous readStatus calls share one status invocation.
  let unlock;
  releaseGate = new Promise(resolve => { unlock = resolve; });
  const p1 = manager.readStatus();
  const p2 = manager.readStatus();
  unlock();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(statusCalls, 1);
  assert.deepEqual(r1.active, []);
  assert.deepEqual(r2.active, []);

  // Next readStatus sees externally changed state (no extra TTL).
  running = 'qwen3';
  const r3 = await manager.readStatus();
  assert.equal(statusCalls, 2);
  assert.deepEqual(r3.active, ['qwen3']);

  // Failures do not poison retries.
  failNextStatus = true;
  const failed = await manager.readStatus();
  assert.equal(failed.available, false);
  const recovered = await manager.readStatus();
  assert.equal(recovered.available, true);
  assert.deepEqual(recovered.active, ['qwen3']);

  // Explicit refresh and stop observe fresh results despite an earlier pending readStatus.
  let unlockPending;
  releaseGate = new Promise(resolve => { unlockPending = resolve; });
  const pendingRead = manager.readStatus();
  const stopped = await manager.stop('qwen3');
  assert.equal(stopped.status, 'ready');
  assert.deepEqual(stopped.snapshot.active, []);
  const refreshed = await manager.refresh();
  assert.deepEqual(refreshed.active, []);
  unlockPending();
  await pendingRead;
});
