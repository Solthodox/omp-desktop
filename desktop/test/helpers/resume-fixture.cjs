const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { execFile, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { promisify } = require('node:util');
const { probe } = require('../../features/installation/discovery.cjs');
const { createServer } = require('../../../scripts/local-text-provider.cjs');
const { writeModelFixture } = require('./model-fixture.cjs');

const run = promisify(execFile);
const OFF_BRANCH = 'Abandoned CLI branch: this must not be in the active conversation.';

function environment(root, testRuntime = true) {
  const home = path.join(root, 'home'), tmp = path.join(root, 'tmp');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.mkdirSync(tmp, { mode: 0o700 });
  const runtime = path.join(root, 'runtime');
  fs.mkdirSync(runtime, { mode: 0o700 });
  return { PATH: '/usr/bin:/bin', HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'), XDG_RUNTIME_DIR: runtime,
    ...(testRuntime && { PI_TEST_SESSION_OWNERS_DIR: path.join(root, 'owners'), PI_TEST_RUNTIME: '1', CI: 'true' }) };
}

// An independent CLI client for small fixture transcripts. It deliberately does not use desktop's
// transport, history projection, catalog, or identity checks to produce its expected results.
async function openCli(omp, env, cwd, file, profileName) {
  const child = spawn(omp, ['--profile', profileName, '--mode', 'rpc-ui', '--no-tools', ...(file ? ['--resume', file] : [])],
    { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  let spawnError;
  child.on('error', err => { spawnError = err; });
  child.stdin.on('error', err => { spawnError ??= err; });
  const exited = new Promise(resolve => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  let next = 0;
  const buffered = [], waiters = [];
  let pumping = false;
  const sequence = new WeakMap();
  let ordinal = 0, settledSequence = 0;
  function pump() {
    if (pumping) return;
    pumping = true;
    (async () => {
      try {
        while (waiters.length) {
          const { value, done } = await lines.next();
          if (done) throw spawnError || new Error('OMP fixture writer closed before the requested frame');
          const item = JSON.parse(value);
          sequence.set(item, ++ordinal);
          if (item.type === 'session_settled') {
            settledSequence = ordinal;
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].predicate(item)) waiters.splice(i, 1)[0].resolve(item);
            }
          } else {
            const index = waiters.findIndex(waiter => waiter.predicate(item));
            if (index >= 0) waiters.splice(index, 1)[0].resolve(item);
            else if (['ready', 'response', 'prompt_result'].includes(item.type)) buffered.push(item);
          }
        }
      } catch (error) {
        for (const waiter of waiters.splice(0)) waiter.reject(error);
      } finally {
        pumping = false;
        if (waiters.length) pump();
      }
    })();
  }
  function frame(predicate) {
    const index = buffered.findIndex(predicate);
    if (index >= 0) return Promise.resolve(buffered.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(new Error('OMP fixture frame timed out'));
      }, 20000);
      waiter.resolve = item => { clearTimeout(timer); resolve(item); };
      waiter.reject = error => { clearTimeout(timer); reject(error); };
      waiters.push(waiter);
      pump();
    });
  }
  async function send(type, fields = {}) {
    const id = `fixture-${++next}`;
    await new Promise((resolve, reject) => child.stdin.write(JSON.stringify({ ...fields, id, type }) + '\n',
      err => err ? reject(err) : resolve()));
    return { id, response: await frame(f => f.type === 'response' && f.id === id && f.command === type) };
  }
  async function command(type, fields = {}) {
    const { response } = await send(type, fields);
    if (!response.success) throw new Error(`OMP fixture ${type} failed: ${response.code || response.error}`);
    return response.data;
  }
  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 7000);
    try {
      const code = await exited;
      if (code !== 0) throw spawnError || new Error(`OMP fixture writer did not exit normally (${code})`);
    } finally { clearTimeout(timer); }
  }
  try {
    await frame(f => f.type === 'ready');
    return {
      command,
      close,
      async beginPrompt(message, images, streamingBehavior) {
        const { id, response } = await send('prompt', {
          message, images, ...(streamingBehavior && { streamingBehavior }),
        });
        if (!response.success) throw new Error(`OMP fixture prompt failed: ${response.code || response.error}`);
        const admission = response.data;
        const result = admission?.agentInvoked === false ? Promise.resolve(undefined) : (async () => {
          const terminal = await frame(f => f.type === 'prompt_result' && f.id === id);
          const after = sequence.get(terminal);
          if (!terminal.sessionSettled && settledSequence <= after) {
            await frame(f => f.type === 'session_settled' && sequence.get(f) > after);
          }
          return terminal;
        })();
        void result.catch(() => {}); // `close` can cancel a caller's other outstanding input.
        return { admission, result };
      },
      async promptOutcome(message, images, streamingBehavior) {
        const { admission, result } = await this.beginPrompt(message, images, streamingBehavior);
        return { admission, result: await result };
      },
      async prompt(message, images) {
        const { admission, result } = await this.promptOutcome(message, images);
        if (admission?.agentInvoked === false) throw new Error('Fixture prompt did not reach the model');
        if (result.status !== 'completed') throw new Error(`Fixture prompt ended ${result.status}`);
      },
      async steerOutcome(message, images) {
        return this.promptOutcome(message, images, 'steer');
      },
      async stopAndRestore() {
        return command('abort_and_restore_queue');
      },
    };
  } catch (err) { await close(); throw err; }
}

async function createResumeFixture(omp, { testRuntime = true, reasoningModel, usageModels = false } = {}) {
  if (!path.isAbsolute(omp)) throw new Error('The fixture requires an absolute installed OMP executable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp resume '));
  const env = environment(root, testRuntime), profile = { mode: 'named', name: 'qa' };
  const models = ['test-local', ...(reasoningModel ? [reasoningModel] : []),
    ...(usageModels ? ['usage-8k', 'usage-16k'] : [])];
  const server = createServer(models), writers = new Set();
  async function close({ preserve = false } = {}) {
    try {
      const results = await Promise.allSettled(Array.from(writers, writer => writer.close()));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    // Private display descendants may finish writing during fixture teardown.
    if (!preserve) fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const agent = writeModelFixture(root, server.address().port, { vision: true, reasoningModel, usageModels });
    const found = await probe(omp, { run: (bin, args, opts) => run(bin, args, { ...opts, env, cwd: root }) });
    if (found.status !== 'ready') throw new Error(found.message);
    async function cliWriter(cwd, file, profileName = 'qa') {
      const client = await openCli(omp, env, cwd, file, profileName);
      const writer = { ...client, async close() { try { await client.close(); } finally { writers.delete(writer); } } };
      writers.add(writer);
      return writer;
    }
    return { root, env, agent, server, profile, version: found.version, cliWriter, close,
      project(name) {
        const cwd = path.join(root, name, 'app');
        fs.mkdirSync(cwd, { recursive: true });
        return cwd;
      },
      async seedChat(cwd, { text, image, branched = false, title, expectedReply, profileName } = {}) {
        const writer = await cliWriter(cwd, undefined, profileName);
        try {
          if (branched) {
            await writer.prompt('CLI branch anchor');
            const { entries } = await writer.command('get_entries');
            const anchor = entries.find(entry => entry.message?.role === 'assistant');
            if (!anchor) throw new Error('CLI did not record the branch anchor');
            await writer.prompt(OFF_BRANCH);
            const result = await writer.command('navigate_tree', { entryId: anchor.id, summarize: false });
            if (result.cancelled) throw new Error('CLI could not create the active branch');
          }
          await writer.prompt(text, image ? [image] : undefined);
          if (expectedReply !== undefined) {
            const { entries } = await writer.command('get_entries');
            const reply = entries.findLast(entry => entry.message?.role === 'assistant')?.message.content;
            const actual = Array.isArray(reply) ? reply.filter(part => part.type === 'text').map(part => part.text).join('') : reply;
            if (actual !== expectedReply) throw new Error(`OMP did not record the expected assistant reply in ${cwd}.`);
          }
          if (title) await writer.command('set_session_name', { name: title });
          const state = await writer.command('get_state');
          return { id: state.sessionId, file: state.sessionFile, cwd };
        } finally { await writer.close(); }
      },
      async lease(cwd, id, leaseEnv = env) {
        const { stdout } = await run(omp, ['--profile', 'qa', 'session', 'lease', '--json', '--', id],
          { env: leaseEnv, cwd, timeout: 15000 });
        return JSON.parse(stdout);
      },
      async exportChat(file) {
        // --export opens a session manager. Isolate even its leases and blobs from the chat under test.
        const control = fs.mkdtempSync(path.join(root, 'export-'));
        try {
          const isolated = environment(control), copied = path.join(control, 'control.jsonl'), output = path.join(control, 'control.html');
          const blobs = path.join(agent, 'blobs');
          const controlAgent = path.join(isolated.HOME, '.omp', 'agent');
          if (fs.existsSync(blobs)) fs.cpSync(blobs, path.join(controlAgent, 'blobs'), { recursive: true });
          fs.copyFileSync(file, copied);
          await run(omp, ['--export', copied, output], { env: isolated, cwd: control, timeout: 20000 });
          const data = fs.readFileSync(output, 'utf8').match(/<script\b[^>]*\bid="session-data"[^>]*>([^<]*)<\/script>/);
          if (!data) throw new Error('OMP export has no embedded session-data');
          return JSON.parse(Buffer.from(data[1], 'base64'));
        } finally { fs.rmSync(control, { recursive: true, force: true }); }
      },
    };
  } catch (err) { await close(); throw err; }
}

module.exports = { createResumeFixture, OFF_BRANCH };
