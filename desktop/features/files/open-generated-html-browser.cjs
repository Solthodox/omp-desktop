const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { relativeHtmlPath } = require('./open-generated-html.cjs');
const { assetRelative, readPreviewAsset, csp } = require('./generated-html-assets.cjs');

const LIFETIME = 10 * 60 * 1000;
const live = new Set();
const MAX_LIVE = 8;
async function openGeneratedHtmlInBrowser({ root, target, shell, isCurrent = () => true }) {
  const relative = relativeHtmlPath(root, target);
  if (!relative || !await readPreviewAsset(root, relative)) {
    return { status: 'error', message: 'Only existing, bounded HTML pages inside the selected project can be opened.' };
  }
  if (!isCurrent()) return { status: 'error', message: 'The selected project changed. Select the page again.' };

  const capability = randomUUID();
  if (live.size >= MAX_LIVE) live.values().next().value();
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (!isCurrent() || request.headers.host !== `127.0.0.1:${server.address()?.port}`) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    let url;
    try { url = new URL(request.url, 'http://127.0.0.1'); } catch {
      response.writeHead(404).end(); return;
    }
    if (url.search || !url.pathname.startsWith(`/${capability}/`)) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    const asset = assetRelative(root, `omp-preview://${capability}/${url.pathname.slice(capability.length + 2)}`, capability);
    const file = asset && await readPreviewAsset(root, asset);
    if (!file || !isCurrent()) {
      response.writeHead(404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': file.mime, 'Content-Security-Policy': `${csp}; sandbox allow-same-origin`,
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (request.method === 'HEAD') response.end(); else response.end(file.bytes);
  });
  server.unref();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const close = () => {
    clearTimeout(expiry);
    live.delete(close);
    server.close();
  };
  const expiry = setTimeout(close, LIFETIME);
  expiry.unref();
  live.add(close);
  if (!isCurrent()) {
    close();
    return { status: 'error', message: 'The selected project changed. Select the page again.' };
  }
  const hash = /^file:/iu.test(target) ? new URL(target).hash : target.includes('#') ? `#${target.split('#').slice(1).join('#')}` : '';
  const url = `http://127.0.0.1:${server.address().port}/${capability}/${relative.split('/').map(encodeURIComponent).join('/')}${hash}`;
  try {
    await shell.openExternal(url);
    return { status: 'ready' };
  } catch {
    close();
    return { status: 'error', message: 'Could not open this page in the browser.' };
  }
}

function closeGeneratedHtmlBrowsers() {
  for (const close of [...live]) close();
}

module.exports = { openGeneratedHtmlInBrowser, closeGeneratedHtmlBrowsers, LIFETIME };
