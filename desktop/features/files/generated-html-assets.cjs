const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { withProjectEntry } = require('./project-files.cjs');

const scheme = 'omp-preview';
const assets = new Map([
  ['.html', ['text/html; charset=utf-8', 2 * 1024 * 1024]], ['.htm', ['text/html; charset=utf-8', 2 * 1024 * 1024]],
  ['.css', ['text/css; charset=utf-8', 1024 * 1024]],
  ['.png', ['image/png', 8 * 1024 * 1024]], ['.jpg', ['image/jpeg', 8 * 1024 * 1024]],
  ['.jpeg', ['image/jpeg', 8 * 1024 * 1024]], ['.gif', ['image/gif', 8 * 1024 * 1024]],
  ['.webp', ['image/webp', 8 * 1024 * 1024]],
]);
const csp = "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'none'; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

function assetRelative(root, requestUrl, host) {
  let url, decoded;
  try { url = new URL(requestUrl); } catch { return null; }
  if (url.protocol !== `${scheme}:` || url.host !== host || url.username || url.password) return null;
  try { decoded = decodeURIComponent(url.pathname); } catch { return null; }
  if (!decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  const relative = decoded.slice(1);
  const parts = relative.split('/');
  if (!relative || parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.'))) return null;
  const candidate = path.resolve(root, ...parts);
  const inside = path.relative(root, candidate);
  if (!inside || inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) return null;
  return parts.join('/');
}

async function readPreviewAsset(root, relative) {
  const type = assets.get(path.extname(relative).toLowerCase());
  if (!type) return null;
  try {
    return await withProjectEntry(root, relative, async (file, stat) => {
      if (!stat.isFile()) return null;
      const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size > type[1]) return null;
        const bytes = Buffer.allocUnsafe(opened.size);
        let offset = 0;
        while (offset < bytes.length) {
          const result = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!result.bytesRead) return null;
          offset += result.bytesRead;
        }
        const final = await handle.stat();
        if (final.dev !== opened.dev || final.ino !== opened.ino || final.size !== opened.size) return null;
        return { bytes, mime: type[0] };
      } finally { await handle.close(); }
    });
  } catch { return null; }
}

module.exports = { assetRelative, readPreviewAsset, csp };
