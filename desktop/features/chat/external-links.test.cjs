const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');
const { externalUrl, publicAddress, faviconBytes, siteFavicon } = require('./external-links.cjs');

test('only explicit ordinary HTTP(S) URLs may leave the desktop', () => {
  assert.equal(externalUrl('https://thehorse.com/horse?q=1#section')?.href,
    'https://thehorse.com/horse?q=1#section');
  assert.equal(externalUrl('http://127.0.0.1:8765/fixture')?.href, 'http://127.0.0.1:8765/fixture');
  for (const value of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,private',
    'https://user:secret@example.com/', ' https://example.com/', 'https://example.com/\u202e',
    'https://' + 'a'.repeat(2050) + '.example.com/']) assert.equal(externalUrl(value), null, value);
});

test('favicon transport refuses local networks and accepts only bounded raster bytes', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.1.1', '192.168.1.1',
    '169.254.1.1', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(publicAddress(address), false, address);
  }
  assert.equal(publicAddress('93.184.216.34'), true);
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
  const png = blobSizedPng();
  assert.equal(faviconBytes(png)?.mimeType, 'image/png');
  assert.equal(faviconBytes(Buffer.from('<svg onload=alert(1)>')), null);
  assert.equal(await siteFavicon('localhost', { request() { throw new Error('network'); } }), null);
  assert.equal(await siteFavicon('public.example.org', {
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    request() { throw new Error('private network'); },
  }), null);
  let chosen;
  const result = await siteFavicon('public.example.org', {
    resolve: async () => [{ address: '127.0.0.1', family: 4 }, { address: '93.184.216.34', family: 4 }],
    request(options, respond) {
      chosen = options;
      const req = new EventEmitter();
      req.end = () => queueMicrotask(() => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = { 'content-length': String(png.length) };
        respond(response);
        response.emit('data', png);
        response.emit('end');
      });
      req.destroy = () => {};
      return req;
    },
  });
  assert.deepEqual(result, { mimeType: 'image/png', data: png.toString('base64') });
  await new Promise(resolve => chosen.lookup('public.example.org', {}, (_error, address, family) => {
    assert.deepEqual([address, family], ['93.184.216.34', 4]);
    resolve();
  }));
  await new Promise(resolve => chosen.lookup('public.example.org', { all: true }, (_error, list) => {
    assert.deepEqual(list, [{ address: '93.184.216.34', family: 4 }]);
    resolve();
  }));
  assert.equal(chosen.path, '/favicon.ico');
});
test('a declared same-site icon is fetched only after the conventional icon is missing', async () => {
  const png = blobSizedPng();
  const paths = [];
  const result = await siteFavicon('public.example.org', {
    pagePath: '/story',
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request(options, respond) {
      paths.push(options.path);
      const req = new EventEmitter();
      req.end = () => queueMicrotask(() => {
        const response = new EventEmitter();
        response.headers = {};
        response.resume = () => {};
        if (options.path === '/favicon.ico') response.statusCode = 404;
        else if (options.path === '/story') {
          response.statusCode = 200;
          response.headers['content-length'] = '128';
          respond(response);
          response.emit('data', Buffer.from('<link rel="apple-touch-icon" href="/assets/site.png">'));
          response.emit('end');
          return;
        } else {
          response.statusCode = 200;
          response.headers['content-length'] = String(png.length);
        }
        respond(response);
        if (response.statusCode === 200) {
          response.emit('data', png);
          response.emit('end');
        }
      });
      req.destroy = () => {};
      return req;
    },
  });
  assert.deepEqual(paths, ['/favicon.ico', '/story', '/assets/site.png']);
  assert.deepEqual(result, { mimeType: 'image/png', data: png.toString('base64') });
});

test('declared remote icons and missing or invalid icons fail closed', async () => {
  let requests = 0;
  const result = await siteFavicon('public.example.org', {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    request(options, respond) {
      requests++;
      const req = new EventEmitter();
      req.end = () => queueMicrotask(() => {
        const response = new EventEmitter();
        response.headers = {};
        response.resume = () => {};
        response.statusCode = options.path === '/favicon.ico' ? 404 : 200;
        respond(response);
        response.emit('data', Buffer.from(options.path === '/' ?
          '<link rel="icon" href="https://icons.example.net/icon.png"><link rel="icon" href="/bad.png">' : '<svg/>'));
        response.emit('end');
      });
      req.destroy = () => {};
      return req;
    },
  });
  assert.equal(result, null);
  assert.equal(requests, 3, 'remote declarations are ignored, while the local declaration is attempted');
});
