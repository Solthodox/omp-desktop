'use strict';

// Anchored file-system traversal shared by the session catalog, maintenance
// helpers and project file views.
//
// Linux: a child of an already-open directory is addressed through
// `/proc/self/fd/<fd>/<name>`, so a parent renamed or swapped for a symlink
// after it was opened cannot redirect the lookup.
//
// macOS (and other POSIX hosts): Node has no openat(2) and `/dev/fd/<fd>` cannot
// be traversed. Every handle opened through a pin set remembers the canonical
// path it was opened at together with its dev:ino. Each later use re-verifies
// that the descriptor still matches that path (fstat vs lstat) and that the
// path has no symlinked component (realpath equality). Symlinks are still
// refused and a swapped directory is detected, but the race window against a
// concurrent ancestor rename is narrower rather than closed. See the README row
// `host-macos-pinned-fs` for the native follow-up.

const fs = require('node:fs');
const nodePath = require('node:path');

const SUPPORTED = new Set(['linux', 'darwin']);

function supportsPinnedFs(platform = process.platform) {
  return SUPPORTED.has(platform);
}

function unsafe() {
  return Object.assign(new Error('Anchored path changed or is unsafe'), { code: 'EUNSAFE', reason: 'unsafe' });
}

const sameNode = (a, b) => a && b && String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);

function createPins({ platform = process.platform, fsImpl = fs } = {}) {
  const linux = platform === 'linux';
  const known = new Map(); // fd -> { path, dev, ino }

  function verifyTarget(fd, target, stat, { canonicalize = false } = {}) {
    if (typeof target !== 'string' || !nodePath.isAbsolute(target)) throw unsafe();
    const opened = stat || fsImpl.fstatSync(fd, { bigint: true });
    const named = fsImpl.lstatSync(target, { bigint: true, throwIfNoEntry: false });
    if (!named || named.isSymbolicLink() || !sameNode(opened, named)) throw unsafe();
    const real = fsImpl.realpathSync(target);
    if (!canonicalize) {
      if (real !== nodePath.resolve(target)) throw unsafe();
      return { stat: opened, path: real };
    }
    const realNamed = fsImpl.lstatSync(real, { bigint: true, throwIfNoEntry: false });
    if (!realNamed || realNamed.isSymbolicLink() || !sameNode(opened, realNamed)) throw unsafe();
    return { stat: opened, path: real };
  }

  /** Register an fd opened at `target` so later child lookups are anchored to it. */
  function adopt(fd, target) {
    if (linux) return fd;
    const { stat, path: canonical } = verifyTarget(fd, target, null, { canonicalize: true });
    known.set(fd, { path: canonical, dev: stat.dev, ino: stat.ino });
    return fd;
  }

  function openSync(target, flags, mode) {
    const fd = mode === undefined ? fsImpl.openSync(target, flags) : fsImpl.openSync(target, flags, mode);
    try { return adopt(fd, target); } catch (error) { fsImpl.closeSync(fd); throw error; }
  }

  /** Path that addresses `fd` itself (its contents, or children via `child`). */
  function pathOf(fd) {
    if (linux) return `/proc/self/fd/${fd}`;
    const entry = known.get(fd);
    if (!entry) throw unsafe();
    const opened = fsImpl.fstatSync(fd, { bigint: true });
    if (!sameNode(opened, entry)) throw unsafe();
    verifyTarget(fd, entry.path, opened);
    return entry.path;
  }

  const child = (fd, name) => nodePath.join(pathOf(fd), name);

  function closeSync(fd) {
    known.delete(fd);
    fsImpl.closeSync(fd);
  }

  /** Open each component of `absolute` relative to its already-open parent. */
  function openChainSync(absolute, flags) {
    if (!nodePath.isAbsolute(absolute) || nodePath.resolve(absolute) !== absolute) throw unsafe();
    const root = nodePath.parse(absolute).root;
    let fd = openSync(root, flags);
    try {
      for (const part of absolute.slice(root.length).split(nodePath.sep).filter(Boolean)) {
        const next = openSync(child(fd, part), flags);
        closeSync(fd);
        fd = next;
      }
      return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  // FileHandle variants for promise-based callers. The path is kept on the
  // handle itself so a reused descriptor number can never inherit it.
  const handles = new WeakMap();

  async function open(target, flags, mode) {
    const handle = await fsImpl.promises.open(target, flags, mode);
    if (linux) return handle;
    try {
      const stat = await handle.stat({ bigint: true });
      const { path: canonical } = verifyTarget(handle.fd, target, stat, { canonicalize: true });
      handles.set(handle, { path: canonical, dev: stat.dev, ino: stat.ino });
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  function handlePath(handle) {
    if (linux) return `/proc/self/fd/${handle.fd}`;
    const entry = handles.get(handle);
    if (!entry || handle.fd < 0) throw unsafe();
    const opened = fsImpl.fstatSync(handle.fd, { bigint: true });
    if (!sameNode(opened, entry)) throw unsafe();
    verifyTarget(handle.fd, entry.path, opened);
    return entry.path;
  }

  /** Mount identity used to refuse crossing a mount boundary. */
  function mountId(fd) {
    if (linux) {
      const match = fsImpl.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8').match(/^mnt_id:\s*(\d+)$/m);
      if (!match) throw unsafe();
      return match[1];
    }
    return `dev:${fsImpl.fstatSync(fd, { bigint: true }).dev}`;
  }

  return { linux, adopt, openSync, pathOf, child, closeSync, openChainSync, open, handlePath, mountId };
}

const defaultPins = createPins();

module.exports = { supportsPinnedFs, createPins, defaultPins, unsafe };
