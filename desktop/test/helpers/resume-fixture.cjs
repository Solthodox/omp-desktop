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
  async function frame(predicate) {
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    try {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw spawnError || new Error('OMP fixture writer closed before the requested frame');
        const item = JSON.parse(value);
        if (predicate(item)) return item;
      }
    } finally { clearTimeout(timer); }
  }
  async function command(type, fields = {}) {
    const id = `fixture-${++next}`;
    await new Promise((resolve, reject) => child.stdin.write(JSON.stringify({ ...fields, id, type }) + '\n',
      err => err ? reject(err) : resolve()));
    const response = await frame(f => f.type === 'response' && f.id === id && f.command === type);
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
    return { command, close, async prompt(message, images) {
      const admission = await command('prompt', { message, images });
      if (admission?.agentInvoked === false) throw new Error('Fixture prompt did not reach the model');
      const id = `fixture-${next}`;
      const result = await frame(f => f.type === 'prompt_result' && f.id === id);
      if (result.status !== 'completed') throw new Error(`Fixture prompt ended ${result.status}`);
      if (!result.sessionSettled) await frame(f => f.type === 'session_settled');
    } };
  } catch (err) { await close(); throw err; }
}

async function createResumeFixture(omp, { testRuntime = true, reasoningModel } = {}) {
  if (!path.isAbsolute(omp)) throw new Error('The fixture requires an absolute installed OMP executable');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp resume '));
  const env = environment(root, testRuntime), profile = { mode: 'named', name: 'qa' };
  const server = createServer(reasoningModel ? ['test-local', reasoningModel] : undefined), writers = new Set();
  async function close({ preserve = false } = {}) {
    try {
      const results = await Promise.allSettled(Array.from(writers, writer => writer.close()));
      const failed = results.find(r => r.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    if (!preserve) fs.rmSync(root, { recursive: true, force: true });
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const agent = writeModelFixture(root, server.address().port, { vision: true, reasoningModel });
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
