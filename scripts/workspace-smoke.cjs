const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline/promises');
const { promisify } = require('node:util');
const { createResumeFixture } = require('../desktop/test/helpers/resume-fixture.cjs');
const { SessionCatalog } = require('../desktop/features/sessions/session-catalog.cjs');

const run = promisify(execFile);
const APP = '/opt/OMP Desktop/omp-desktop';
const PACKAGE = 'omp-desktop';
const CANDIDATE = require('../package.json').version;
const MODEL = 'localfixture/test-local';
const TITLE = 'Workspace comparison';

async function checkInstalledPackage() {
  if (process.platform !== 'linux') throw new Error('The workspace candidate requires Linux.');
  const query = async (...args) => (await run('/usr/bin/dpkg-query', args,
    { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 10000 })).stdout.trim();
  const expected = `Install the reviewed ${PACKAGE} ${CANDIDATE} Debian package in the disposable account/VM first.`;
  let status;
  try { status = await query('-W', '-f=${db:Status-Status}\t${db:Status-Eflag}\t${Version}', PACKAGE); }
  catch { throw new Error(`No installed candidate could be verified. ${expected}`); }
  if (status !== `installed\tok\t${CANDIDATE}`) throw new Error(`Installed ${PACKAGE}: ${status}. ${expected}`);
  if (await query('-S', APP) !== `${PACKAGE}: ${APP}`) throw new Error(`The installed candidate does not own ${APP}.`);
  await fs.promises.access(APP, fs.constants.X_OK);
  return CANDIDATE;
}

async function prepareWorkspace(omp) {
  if (typeof omp !== 'string' || !path.isAbsolute(omp)) throw new Error('Pass the absolute path of the installed omp.');
  omp = await fs.promises.realpath(omp);
  // Unlike isolated transport tests, use normal OMP ownership, startup and configuration rules.
  const f = await createResumeFixture(omp, { testRuntime: false, reasoningModel: 'test-reasoning', usageModels: true });
  try {
    const { root, env } = f;
    const bin = path.join(env.HOME, '.local', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(omp, path.join(bin, 'omp'));
    env.PATH = `${bin}:${env.PATH}`;
    env.OMP_PROFILE = f.profile.name;
    env.TERM = 'xterm-256color';
    fs.appendFileSync(path.join(f.agent, 'config.yml'), 'tools:\n  approvalMode: always-ask\nimages:\n  noAutoResize: true\n');

    const projects = path.join(root, 'projects'), files = path.join(root, 'files');
    const corpus = (script, ...args) => run('/usr/bin/python3', ['-B', path.join(__dirname, script), ...args],
      { env, cwd: root, timeout: 30000 });
    // Create the worktree at its FINAL location; neither half of Git's pointer/backlink pair is moved.
    await corpus('make_git_fixture.py', '--workspace-layout', projects);
    await corpus('make_file_fixture.py', files);
    const project = side => path.join(projects, side, 'app');
    for (const [side, source] of [['north', 'North project'], ['south', 'South project']]) {
      const cwd = project(side), nested = path.join(cwd, 'nested');
      fs.renameSync(path.join(files, source, 'nested'), nested);
      fs.copyFileSync(path.join(nested, 'tile.png'), path.join(cwd, 'tile.png'));
      const [marker] = fs.readFileSync(path.join(nested, 'guide.txt'), 'utf8').split('\n', 1);
      fs.writeFileSync(path.join(cwd, 'marker.txt'), marker + '\n');
    }

    const north = await f.seedChat(project('north'), { text: 'seed north workspace', expectedReply: 'NORTH-SAVED-REPLY', title: TITLE });
    const south = await f.seedChat(project('south'), { text: 'seed south workspace', expectedReply: 'SOUTH-SAVED-REPLY', title: TITLE });
    const held = await f.seedChat(path.join(projects, 'Linked project'), { text: 'CLI owner', title: 'Held by fixture CLI' });
    const owner = await f.cliWriter(held.cwd, held.file);
    const state = await owner.command('get_state');
    const ownership = await f.lease(held.cwd, held.id);
    if (state.sessionId !== held.id || state.sessionFile !== held.file || !ownership.held.includes(held.id)) {
      throw new Error('The fixture CLI did not acquire the expected original journal.');
    }
    let releasing, closing;
    const releaseWriter = () => releasing ??= owner.close();
    const close = (options) => closing ??= releaseWriter().finally(() => f.close(options));
    return { ...f, omp, model: MODEL, north, south, held, releaseWriter, close };
  } catch (err) { await f.close(); throw err; }
}

async function listWorkspaceChats({ north, env, profile, version }) {
  // Read a new, named-profile snapshot every time. No CLI writer/export just to find a new ID.
  const catalog = new SessionCatalog(), request = { cwd: north.cwd, env, profile, version };
  const result = [];
  let cursor;
  do {
    const page = await catalog.list({ ...request, cursor });
    if (page.status !== 'ready') throw new Error(page.message);
    for (const { handle } of page.sessions) {
      const row = await catalog.resolve(handle);
      if (row.status !== 'ready') throw new Error(row.message);
      result.push({ id: row.id, file: row.path, cwd: row.cwd, title: row.title });
    }
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const shell = argv => argv.map(quote).join(' ');
function scopedCommand(f, cwd, ...argv) {
  return shell(['/usr/bin/env', '-i', '-C', cwd, ...Object.entries(f.env).map(([k, v]) => `${k}=${v}`),
    f.omp, '--profile', f.profile.name, ...argv]);
}
function resumeCommand(f, row) {
  return scopedCommand(f, row.cwd, '--resume', row.file);
}

// Preserve only access to the current display. Never forward a desktop/keyring bus, an auth
// broker, provider credentials or the parent's runtime directory into the disposable session.
function displayEnvironment() {
  const display = {}, parent = process.env;
  if (parent.DISPLAY) {
    display.DISPLAY = parent.DISPLAY;
    const auth = parent.XAUTHORITY || path.join(os.homedir(), '.Xauthority');
    if (fs.existsSync(auth)) display.XAUTHORITY = path.resolve(auth);
  }
  if (parent.WAYLAND_DISPLAY) {
    if (path.isAbsolute(parent.WAYLAND_DISPLAY)) display.WAYLAND_DISPLAY = parent.WAYLAND_DISPLAY;
    else if (parent.XDG_RUNTIME_DIR) display.WAYLAND_DISPLAY = path.join(parent.XDG_RUNTIME_DIR, parent.WAYLAND_DISPLAY);
  }
  if (!display.DISPLAY && !display.WAYLAND_DISPLAY) throw new Error('Launch from a terminal with X11 or Wayland display access.');
  if (['x11', 'wayland'].includes(parent.XDG_SESSION_TYPE)) display.XDG_SESSION_TYPE = parent.XDG_SESSION_TYPE;
  return display;
}

function printChat(label, f, row) {
  console.log(`\n${label}: ID ${row.id}\n  Project: ${row.cwd}\n  Journal: ${row.file}\n  Resume from another terminal after Desktop closes:\n${resumeCommand(f, row)}`);
}

async function main(omp) {
  const candidate = await checkInstalledPackage(); // Never start a stale /opt installation, even briefly.
  if (!process.stdin.isTTY) throw new Error('Use an interactive terminal to release the writer and confirm final cleanup.');
  const display = displayEnvironment();
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const stop = new AbortController();
  let f, app, exited;
  let comparisonsFinished = false;
  const interrupt = () => { stop.abort(); if (app?.pid && app.exitCode === null && app.signalCode === null) app.kill(); };
  terminal.once('close', interrupt);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const ask = text => terminal.question(text, { signal: stop.signal });
  try {
    f = await prepareWorkspace(omp);
    stop.signal.throwIfAborted();
    const seeds = [f.north, f.south, f.held];
    console.log(`Candidate ${PACKAGE} ${candidate}: ${APP}\nFixture: ${f.root}\nPrivate HOME: ${f.env.HOME}\nOMP ${f.version}: ${f.omp}\nProfile: inherited ${f.profile.name}\nModel: ${f.model}\nLoopback provider: http://127.0.0.1:${f.server.address().port}/v1\nDesktop starts a fresh no-tools chat in North. To test tools, choose Chat with configured tools for the next chat in Settings.`);
    printChat('North — Workspace comparison (NORTH-SAVED-REPLY)', f, f.north);
    printChat('South — Workspace comparison (SOUTH-SAVED-REPLY)', f, f.south);
    printChat('Held by fixture CLI', f, f.held);
    console.log('\nBefore AND after browsing (before releasing the writer), compare both outputs in another terminal:');
    console.log(shell(['/usr/bin/sha256sum', '--', ...seeds.map(r => r.file)]));
    console.log(scopedCommand(f, f.north.cwd, 'session', 'lease', '--json', '--', ...seeds.map(r => r.id)));
    console.log('Expected: identical hashes; only the Held ID is held and none unknown.');
    app = spawn(APP, [], { env: { ...f.env, ...display }, cwd: f.north.cwd, stdio: ['ignore', 'inherit', 'inherit'] });
    exited = new Promise((resolve, reject) => {
      app.once('error', reject);
      app.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`Desktop exited ${signal || code}.`)));
    });
    await Promise.all([exited, (async () => {
      while ((await ask('\nAfter trying the held chat, press Enter here to release ONLY its CLI writer: ')).trim()) {}
      await f.releaseWriter();
      console.log(`Released ${f.held.id}. Retry that same row. Leave this launcher running and close Desktop when finished.`);
    })()]);

    const originals = new Map(seeds.map((r, i) => [r.id, ['North original', 'South original', 'Held original'][i]]));
    console.log('\nDesktop closed. The provider and private profile are still live. Use these commands in a SECOND terminal. Compare the North desktop reply once and the separate New chat, then exit each CLI normally.');
    for (;;) {
      const rows = await listWorkspaceChats(f);
      for (const row of rows) printChat(originals.get(row.id) || 'Newly materialized chat', f, row);
      for (const [id, label] of originals) if (!rows.some(row => row.id === id)) console.error(`Missing ${label}: ${id}`);
      if (!rows.some(row => !originals.has(row.id))) console.log('No separate new ID found in qa.');
      if ((await ask('\nType list to refresh. Press Enter ONLY after CLI comparisons finish and all CLI writers have exited, to remove the fixture: ')).trim()) continue;
      if (rows.length) {
        const { stdout } = await run(f.omp, ['--profile', f.profile.name, 'session', 'lease', '--json', '--', ...rows.map(r => r.id)],
          { cwd: f.north.cwd, env: f.env, timeout: 15000 });
        const leases = JSON.parse(stdout);
        if (!Array.isArray(leases.held) || !Array.isArray(leases.unknown)) throw new Error('Cannot verify fixture writer ownership.');
        if (leases.held.length || leases.unknown.length) {
          console.error('A fixture lease is held or unknown. Close the comparison CLI before cleanup.');
          continue;
        }
      }
      comparisonsFinished = true;
      break;
    }
  } finally {
    interrupt();
    terminal.close();
    try {
      if (exited) await exited.catch(() => {}); // Do not remove a live Desktop writer's HOME on interruption.
      if (f) {
        const preserve = Boolean(app?.pid) && !comparisonsFinished;
        if (preserve) console.error(`Comparisons were not confirmed. Keeping the fixture journals at ${f.root}; remove only after all fixture writers have exited.`);
        await f.close({ preserve });
      }
    } finally {
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
    }
  }
}

if (require.main === module) {
  if (process.argv.length !== 3 || !path.isAbsolute(process.argv[2])) {
    console.error('Usage: node scripts/workspace-smoke.cjs "$(command -v omp)"');
    process.exitCode = 2;
  } else main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { prepareWorkspace, listWorkspaceChats, resumeCommand, checkInstalledPackage };
