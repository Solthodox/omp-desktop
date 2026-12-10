const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const { savedImage } = require('../attachments/image-input.cjs');

const MAX_URL = 2048;
const MAX_FAVICON = 64 * 1024;
const MAX_HTML = 256 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function externalUrl(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL || value !== value.trim() || /\p{C}/u.test(value)) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname && !url.username && !url.password &&
      url.href.length <= MAX_URL ? url : null;
  } catch { return null; }
}

function publicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 ||
      a === 172 && b >= 16 && b <= 31 || a === 192 && (b === 168 || b === 0) ||
      a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19));
  }
  if (family === 6) {
    const lower = address.toLowerCase();
    return /^[23]/u.test(lower) && !lower.startsWith('2001:db8:') && !lower.includes('.');
  }
  return false;
}

function faviconBytes(bytes) {
  if (bytes.subarray(0, 8).equals(PNG)) {
    const data = bytes.toString('base64');
    return savedImage({ mimeType: 'image/png', data }) ? { mimeType: 'image/png', data } : null;
  }
  if (bytes.length >= 22 && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1 && bytes.readUInt16LE(4) > 0) {
    const size = bytes.readUInt32LE(14), offset = bytes.readUInt32LE(18);
    if (offset >= 22 && size > 0 && offset + size <= bytes.length) return { mimeType: 'image/x-icon', data: bytes.toString('base64') };
  }
  for (const [mimeType, signature] of [['image/jpeg', [0xff, 0xd8]], ['image/webp', null]]) {
    const data = bytes.toString('base64');
    if (mimeType === 'image/jpeg' && bytes[0] === signature[0] && bytes[1] === signature[1] ||
        mimeType === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
      if (savedImage({ mimeType, data })) return { mimeType, data };
    }
  }
  return null;
}

function iconLinks(html, hostname) {
  const icons = [];
  for (const tag of html.matchAll(/<link\b[^>]*>/giu)) {
    const attrs = new Map();
    for (const attr of tag[0].matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gu)) {
      attrs.set(attr[1].toLowerCase(), attr[2] ?? attr[3] ?? attr[4]);
    }
    const href = attrs.get('href');
    if (!href || !/\bicon\b/iu.test(attrs.get('rel') || '')) continue;
    try {
      const url = new URL(href, `https://${hostname}/`);
      if (url.protocol === 'https:' && url.hostname.toLowerCase() === hostname.toLowerCase() &&
          !url.username && !url.password && url.href.length <= MAX_URL) icons.push(url.pathname + url.search);
    } catch {}
  }
  return [...new Set(icons)].slice(0, 4);
}

async function siteFavicon(hostname, { resolve = dns.lookup, request = https.request, pagePath = '/' } = {}) {
  if (typeof hostname !== 'string' || hostname.length > 253 || net.isIP(hostname) || !hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal|test|example)$/iu.test(hostname)) return null;
  const requestPath = async (path, limit, accept) => {
    const url = new URL(path, `https://${hostname}/`);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== hostname.toLowerCase()) return null;
    let addresses;
    try { addresses = await resolve(hostname, { all: true }); } catch { return null; }
    const address = addresses?.find(item => publicAddress(item.address));
    if (!address) return null;
    return new Promise(resolveResult => {
      let finished = false;
      const finish = result => { if (!finished) { finished = true; resolveResult(result); } };
      let req;
      try {
        req = request({ hostname, servername: hostname, port: 443, path: url.pathname + url.search, method: 'GET',
          headers: { Accept: accept, 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) OMP-Desktop/1.0' }, timeout: 3000,
          lookup: (_host, options, callback) => {
            if (options?.all) callback(null, [{ address: address.address, family: address.family }]);
            else callback(null, address.address, address.family);
          },
        }, response => {
        if (response.statusCode >= 300 && response.statusCode < 400) {
          const location = response.headers.location;
          response.resume();
          if (!location) { finish(null); return; }
          try {
            const redirect = new URL(location, url);
            if (redirect.protocol === 'https:' && redirect.hostname.toLowerCase() === hostname.toLowerCase() &&
                !redirect.username && !redirect.password && redirect.href.length <= MAX_URL) finish({ redirect: redirect.pathname + redirect.search });
            else finish(null);
          } catch { finish(null); }
          return;
        }
        if (response.statusCode !== 200 || Number(response.headers['content-length']) > limit) {
          response.resume(); finish(null); return;
        }
        const chunks = [];
        let length = 0;
        response.on('data', chunk => {
          length += chunk.length;
          if (length > limit) { req.destroy(); finish(null); }
          else chunks.push(chunk);
        });
        response.on('end', () => finish(Buffer.concat(chunks, length)));
        response.on('error', () => finish(null));
        });
      } catch { finish(null); return; }
      req.on('timeout', () => { req.destroy(); finish(null); });
      req.on('error', () => finish(null));
      req.end();
    });
  };
  const fetch = async (path, limit, accept, redirects = 0) => {
    const data = await requestPath(path, limit, accept);
    if (data?.redirect && redirects < 3) return fetch(data.redirect, limit, accept, redirects + 1);
    return data?.redirect ? null : data;
  };
  const direct = await fetch('/favicon.ico', MAX_FAVICON, 'image/x-icon,image/png,image/jpeg,image/webp');
  const icon = direct && faviconBytes(direct);
  if (icon) return icon;
  const pages = pagePath !== '/' && typeof pagePath === 'string' && pagePath.startsWith('/') && pagePath.length <= MAX_URL ?
    [pagePath, '/'] : ['/'];
  for (const page of pages) {
    const html = await fetch(page, MAX_HTML, 'text/html');
    if (!html) continue;
    for (const path of iconLinks(html.toString('utf8'), hostname)) {
      const bytes = await fetch(path, MAX_FAVICON, 'image/x-icon,image/png,image/jpeg,image/webp');
      const discovered = bytes && faviconBytes(bytes);
      if (discovered) return discovered;
    }
  }
  return null;
}

module.exports = { externalUrl, publicAddress, faviconBytes, siteFavicon };

