import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getActiveProfile, getAgentDir } from '@oh-my-pi/pi-utils';
import { loadPinnedSessionIds, setSessionPinned } from '@oh-my-pi/pi-coding-agent/session/session-pins';

const READ = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const LIMIT = 1024 * 1024;
const send = (event, data) => fs.writeSync(4, JSON.stringify({ event, ...data }) + '\n');
const fail = reason => { throw Object.assign(new Error('Pin operation refused'), { reason }); };
// Anchored traversal: /proc/self/fd on Linux, verified-path walk on macOS.
const { createPins } = createRequire(import.meta.url)('../platform/pinned-dir.cjs');
const pins = createPins();
const fdPath = fd => pins.pathOf(fd);

function openAgent(root) {
  try {
    return pins.openChainSync(root, READ | fs.constants.O_DIRECTORY);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function inspect(plan, requireFile = false) {
  const root = plan.agentConfigRoot;
  if (path.resolve(getAgentDir()) !== root || getActiveProfile() !== plan.profile.name) fail('scope');
  const dir = openAgent(root);
  if (dir === undefined) {
    if (requireFile) fail('partial');
    return;
  }
  try {
    const file = path.join(fdPath(dir), 'session-pins.json');
    fs.accessSync(fdPath(dir), fs.constants.W_OK | fs.constants.X_OK);
    const lock = fs.lstatSync(`${file}.lock`, { throwIfNoEntry: false });
    if (lock && (!lock.isFile() || lock.nlink !== 1)) fail('pins');
    let fd;
    try { fd = fs.openSync(file, READ); }
    catch (error) { if (!requireFile && error.code === 'ENOENT') return; throw error; }
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(LIMIT)) fail('pins');
      const bytes = Buffer.allocUnsafe(Number(stat.size) + 1);
      let size = 0;
      while (size < bytes.length) {
        const read = fs.readSync(fd, bytes, size, bytes.length - size, size);
        if (!read) break;
        size += read;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      if (BigInt(size) !== stat.size || after.mtimeNs !== stat.mtimeNs || after.size !== stat.size) fail('pins');
      const ids = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) fail('pins');
      return ids.includes(plan.id);
    } finally { fs.closeSync(fd); }
  } finally { pins.closeSync(dir); }
}

export default async function pin(api) {
  let writing = false, result;
  try {
    const plan = JSON.parse(fs.readFileSync(3, 'utf8'));
    if (api.pi.VERSION !== plan.version || typeof loadPinnedSessionIds !== 'function' || typeof setSessionPinned !== 'function') fail('unsupported');
    send('started');
    if (plan.action !== 'pin' || typeof plan.id !== 'string' || !plan.id || plan.id.length > 128 ||
        typeof plan.pinned !== 'boolean' || !['default', 'named'].includes(plan.profile?.mode) ||
        !path.isAbsolute(plan.agentConfigRoot) || path.resolve(plan.agentConfigRoot) !== plan.agentConfigRoot) fail('scope');
    inspect(plan);
    send('prepared', { id: plan.id });
    let permission;
    try { permission = JSON.parse(fs.readFileSync(5, 'utf8')); } catch { fail('scope'); }
    if (permission?.apply !== true) fail('scope');
    inspect(plan);
    writing = true;
    await setSessionPinned(plan.id, plan.pinned);
    const saved = await loadPinnedSessionIds();
    if (inspect(plan, true) !== plan.pinned || saved.has(plan.id) !== plan.pinned) fail('partial');
    result = { event: 'done', pinned: plan.pinned };
  } catch (error) {
    const reason = writing ? 'partial' : ['unsupported', 'scope', 'pins'].includes(error.reason) ? error.reason : 'pins';
    result = { event: 'failed', reason };
  }
  send(result.event, result);
}
