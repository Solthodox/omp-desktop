const dns = require('node:dns').promises;
const https = require('node:https');
const net = require('node:net');
const { savedImage } = require('../attachments/image-input.cjs');

const MAX_URL = 2048;
const MAX_FAVICON = 64 * 1024;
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
    return /^[23]/u.test(lower) && !lower.startsWith('2001:db8:') && !lower.startsWith('2001:db8::') &&
      !lower.includes('.'); // No mapped IPv4 addresses.
  }
  return false;
}

function faviconBytes(bytes) {
  if (bytes.subarray(0, 8).equals(PNG) && savedImage({ mimeType: 'image/png', data: bytes.toString('base64') })) {
    return { mimeType: 'image/png', data: bytes.toString('base64') };
  }
  if (bytes.length >= 22 && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1 && bytes.readUInt16LE(4) > 0) {
    const size = bytes.readUInt32LE(14), offset = bytes.readUInt32LE(18);
    if (offset >= 22 && size > 0 && offset + size <= bytes.length) return { mimeType: 'image/x-icon', data: bytes.toString('base64') };
  }
  return null;
}

async function siteFavicon(hostname, { resolve = dns.lookup, request = https.request } = {}) {
  if (typeof hostname !== 'string' || hostname.length > 253 || net.isIP(hostname) || !hostname.includes('.') ||
      /(?:^|\.)(?:localhost|local|internal|test|example)$/iu.test(hostname)) return null;
  let addresses;
  try { addresses = await resolve(hostname, { all: true }); }
  catch { return null; }
  const address = addresses?.find(item => publicAddress(item.address));
  if (!address) return null;
  return new Promise(resolveResult => {
    let finished = false;
    const finish = result => { if (!finished) { finished = true; resolveResult(result); } };
    const req = request({ hostname, servername: hostname, port: 443, path: '/favicon.ico', method: 'GET',
      headers: { Accept: 'image/x-icon,image/png' }, timeout: 3000,
      lookup: (_host, _options, callback) => callback(null, address.address, address.family),
    }, response => {
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > MAX_FAVICON) {
        response.resume(); finish(null); return;
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_FAVICON) { req.destroy(); finish(null); }
        else chunks.push(chunk);
      });
      response.on('end', () => finish(faviconBytes(Buffer.concat(chunks, length))));
      response.on('error', () => finish(null));
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end();
  });
}

module.exports = { externalUrl, publicAddress, faviconBytes, siteFavicon };
