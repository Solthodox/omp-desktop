const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { defaultPins, supportsPinnedFs } = require('../platform/pinned-dir.cjs');

const MAX_ENTRIES = 500;
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 6) === 'GIF87a' || bytes.toString('ascii', 0, 6) === 'GIF89a') return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

async function withProjectEntry(root, relative, visit) {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.includes('\0')) {
    throw new Error('Select a file inside the project.');
  }
  const components = relative === '' ? [] : relative.split(process.platform === 'win32' ? /[\\/]/ : '/');
  if (components.some(part => !part || part === '.' || part === '..' ||
      (process.platform === 'win32' && part.includes(':')))) {
    throw new Error('Select a file inside the project.');
  }
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const pin = supportsPinnedFs(process.platform);
  let directory = pin ? await defaultPins.open(root, directoryFlags) : null;
  try {
    let target = directory ? defaultPins.handlePath(directory) : root;
    let stat = directory ? await directory.stat() : await fs.lstat(root);
    for (const part of components) {
      if (!stat.isDirectory()) throw new Error('Choose a directory to browse.');
      target = path.join(target, part);
      stat = await fs.lstat(target);
      if (stat.isSymbolicLink()) throw new Error('Symlinks are not previewed; choose a file in this project.');
      if (pin && stat.isDirectory()) {
        // Keep traversal anchored even if a directory name changes during
        // listing/preview. Opening the next component cannot follow a symlink.
        const child = await defaultPins.open(target, directoryFlags);
        await directory.close();
        directory = child;
        target = defaultPins.handlePath(directory);
      }
    }
    return await visit(target, stat);
  } finally { await directory?.close(); }
}

async function readSnapshot(file, stat, imageOnly = false) {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw new Error('File changed while opening it. Refresh files.');
    }
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    const mime = imageMime(header.subarray(0, bytesRead));
    const extension = path.extname(file).toLowerCase();
    const imageExtension = ['.png', '.jpg', '.jpeg', '.webp'].includes(extension);
    const limit = imageOnly || mime ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
    if (imageOnly && (!imageExtension || !['image/png', 'image/jpeg', 'image/webp'].includes(mime))) {
      return { status: 'unsupported', message: 'Unsupported project image.' };
    }
    if (imageOnly && (extension === '.png' ? mime !== 'image/png' :
        ['.jpg', '.jpeg'].includes(extension) ? mime !== 'image/jpeg' : mime !== 'image/webp')) {
      return { status: 'unsupported', message: 'Image extension does not match its file signature.' };
    }
    if (opened.size > limit) return { status: 'unsupported', message: `File exceeds the ${imageOnly || mime ? '8 MiB image' : '1 MiB text'} preview limit.` };
    const bytes = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw new Error('File changed while reading it. Refresh files.');
      offset += result.bytesRead;
    }
    if ((await handle.stat()).size !== opened.size) throw new Error('File changed while reading it. Refresh files.');
    if (mime) return { status: 'ready', kind: 'image', mime, data: bytes.toString('base64') };
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (text.includes('\0')) throw new Error('binary');
      return { status: 'ready', kind: 'text', text };
    } catch {
      return { status: 'unsupported', message: 'Binary or non-UTF-8 file; preview unavailable.' };
    }
  } finally { await handle.close(); }
}

async function inspectProjectFiles(selection) {
  try {
    if (typeof selection?.cwd !== 'string' || !path.isAbsolute(selection.cwd)) {
      throw new Error('Choose an existing project directory.');
    }
    const root = await fs.realpath(selection.cwd);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('Choose an existing project directory.');
    if (['directories', 'references'].includes(selection.action)) {
      const paths = selection.relative;
      if (!Array.isArray(paths) || paths.length > 64) throw new Error('Choose a file action.');
      const directories = [], files = [];
      for (const name of paths) {
        if (typeof name !== 'string' || !name || name.length > 4096 || name.split('/').includes('.git')) continue;
        try {
          const kind = await withProjectEntry(root, name, (_, stat) => stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : null);
          if (kind === 'directory') directories.push(name);
          if (kind === 'file') files.push(name);
        } catch { /* Missing, inaccessible and symlinked paths all stay plain text. */ }
      }
      return { status: 'ready', directories, ...(selection.action === 'references' && { files }) };
    }
    if (!['list', 'preview'].includes(selection.action)) throw new Error('Choose a file action.');
    const relative = selection.relative ?? '';
    return await withProjectEntry(root, relative, async (target, stat) => {
      if (selection.action === 'list') {
        if (!stat.isDirectory()) throw new Error('Choose a directory to browse.');
        const entries = [];
        for await (const item of await fs.opendir(target)) {
          if (item.name === '.git') continue;
          if (entries.length === MAX_ENTRIES) throw new Error('Directory has too many entries to preview.');
          entries.push({ name: item.name,
            kind: item.isDirectory() ? 'directory' : item.isFile() ? 'file' : item.isSymbolicLink() ? 'symlink' : 'unsupported' });
        }
        entries.sort((a, b) => (a.kind === 'directory' ? 0 : 1) - (b.kind === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
        return { status: 'ready', root, relative, entries };
      }
      if (!stat.isFile()) throw new Error('Choose a regular file to preview.');
      return { root, relative, ...await readSnapshot(target, stat, selection.action === 'image') };
    });
  } catch (error) {
    const message = error.message;
    if (message === 'Choose an existing project directory.' || message === 'Select a file inside the project.' ||
        message === 'Symlinks are not previewed; choose a file in this project.' ||
        message === 'Choose a file action.' || message === 'Choose a directory to browse.' ||
        message === 'Choose a regular file to preview.' || message === 'Directory has too many entries to preview.' ||
        message === 'File changed while opening it. Refresh files.' || message === 'File changed while reading it. Refresh files.') {
      return { status: 'error', message };
    }
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { status: 'error', message: 'File or directory no longer exists. Refresh files.' };
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return { status: 'error', message: 'Permission denied while previewing this path.' };
    }
    return { status: 'error', message: 'Could not preview this project path.' };
  }
}

async function resolveProjectEntryPath({ cwd, relative }) {
  try {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Choose an existing project directory.');
    const root = await fs.realpath(cwd);
    if (!(await fs.stat(root)).isDirectory()) throw new Error('Choose an existing project directory.');
    if (typeof relative !== 'string' || !relative.trim()) throw new Error('Select a file inside the project.');
    let rel = relative.trim();
    if (rel.startsWith('file://')) {
      try { rel = decodeURIComponent(new URL(rel).pathname); } catch { throw new Error('Select a file inside the project.'); }
    }
    if (path.isAbsolute(rel)) {
      const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
      if (rel === root) rel = '';
      else if (rel.startsWith(normalizedRoot)) rel = rel.slice(normalizedRoot.length);
      else throw new Error('Select a file inside the project.');
    }
    rel = rel.replace(/^(?:\.\/)+/u, '');
    return await withProjectEntry(root, rel, (_, stat) => {
      if (!stat.isFile() && !stat.isDirectory()) throw new Error('Select a file inside the project.');
      return { status: 'ready', fullPath: rel ? path.join(root, rel) : root };
    });
  } catch (error) {
    return { status: 'error', message: error.message || 'Could not resolve this project path.' };
  }
}

module.exports = { inspectProjectFiles, resolveProjectEntryPath, imageMime, withProjectEntry, readSnapshot };
