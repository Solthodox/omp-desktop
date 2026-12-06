const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { profileArgs } = require('../workspace/workspace.cjs');
const run = promisify(execFile);
const retry = 'Retry after closing the other writer.';

async function prepareResume(catalog, handle, executable, { env = process.env, version } = {}) {
  const row = await catalog.resolve(handle);
  if (row.status !== 'ready') return { ...row, invalidSelection: true };
  try {
    const { stdout } = await run(executable, [...profileArgs(row.profile), 'session', 'lease', '--json', '--', row.id],
      { cwd: row.cwd, env, shell: false, timeout: 10000, maxBuffer: 65536 });
    const lease = JSON.parse(stdout);
    for (const key of ['held', 'unknown']) {
      if (!Array.isArray(lease?.[key]) || lease[key].some(id => id !== row.id)) throw new Error();
    }
    if (lease.held.includes(row.id)) return { status: 'unavailable', message: `This session has a writer. ${retry}` };
    if (lease.unknown.includes(row.id)) throw new Error();
  } catch {
    return { status: 'unavailable', message: `OMP could not verify session ownership. ${retry}` };
  }
  // A lease probe observes but does not reserve. Resolve again after the subprocess;
  // the RPC handshake must independently verify the file the writer actually opened.
  const current = await catalog.resolve(handle);
  if (current.status !== 'ready') return { ...current, invalidSelection: true };
  return { status: 'ready', resume: { ...current, version } };
}

module.exports = { prepareResume };
