const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { withProjectEntry } = require('./project-files.cjs');
const { relativeHtmlPath } = require('./open-generated-html.cjs');

const scheme = 'omp-preview';
const assets = new Map([
  ['.html', ['text/html; charset=utf-8', 2 * 1024 * 1024]], ['.htm', ['text/html; charset=utf-8', 2 * 1024 * 1024]],
  ['.css', ['text/css; charset=utf-8', 1024 * 1024]],
  ['.png', ['image/png', 8 * 1024 * 1024]], ['.jpg', ['image/jpeg', 8 * 1024 * 1024]],
  ['.jpeg', ['image/jpeg', 8 * 1024 * 1024]], ['.gif', ['image/gif', 8 * 1024 * 1024]],
  ['.webp', ['image/webp', 8 * 1024 * 1024]],
]);
const csp = "default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'none'; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";

function registerPreviewScheme(protocol) {
  protocol.registerSchemesAsPrivileged([{ scheme, privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
}

function assetRelative(root, requestUrl, host) {
  let url;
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

async function openGeneratedHtmlWindow({ root, target, BrowserWindow, parent, isCurrent = () => true }) {
  const relative = relativeHtmlPath(root, target);
  if (!relative || !await readPreviewAsset(root, relative)) {
    return { status: 'error', message: 'Only existing, bounded HTML pages inside the selected project can be opened.' };
  }
  if (!isCurrent()) return { status: 'error', message: 'The selected project changed. Select the page again.' };

  const host = randomUUID();
  const partition = `omp-preview-${randomUUID()}`;
  const child = new BrowserWindow({
    parent, width: 1000, height: 760, minWidth: 480, minHeight: 360,
    title: path.basename(relative),
    webPreferences: { partition, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: false },
  });
  const session = child.webContents.session;
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.on('will-download', (_event, item) => item.cancel());
  session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    let url;
    try { url = new URL(details.url); } catch { callback({ cancel: true }); return; }
    callback({ cancel: url.protocol !== `${scheme}:` || url.host !== host || Boolean(url.username || url.password) });
  });
  await session.protocol.handle(scheme, async request => {
    const asset = assetRelative(root, request.url, host);
    const loaded = asset && await readPreviewAsset(root, asset);
    if (!loaded) return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    return new Response(loaded.bytes, { status: 200, headers: {
      'Content-Type': loaded.mime, 'Content-Security-Policy': csp,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    } });
  });
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  child.webContents.on('will-navigate', (event, destination) => {
    let url;
    try { url = new URL(destination); } catch { event.preventDefault(); return; }
    if (url.protocol !== `${scheme}:` || url.hostname !== host || !assetRelative(root, destination, host) ||
        !['.html', '.htm'].includes(path.extname(url.pathname).toLowerCase())) event.preventDefault();
  });
  if (!isCurrent()) {
    child.close();
    return { status: 'error', message: 'The selected project changed. Select the page again.' };
  }
  const hash = /^file:/iu.test(target) ? new URL(target).hash : target.includes('#') ? `#${target.split('#').slice(1).join('#')}` : '';
  await child.loadURL(`${scheme}://${host}/${relative.split('/').map(encodeURIComponent).join('/')}${hash}`);
  return { status: 'ready' };
}

module.exports = { registerPreviewScheme, assetRelative, readPreviewAsset, openGeneratedHtmlWindow };
