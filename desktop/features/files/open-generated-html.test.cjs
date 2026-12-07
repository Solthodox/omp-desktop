const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { relativeHtmlPath, openGeneratedHtmlFromSelection } = require('./open-generated-html.cjs');
const { assetRelative, readPreviewAsset, openGeneratedHtmlWindow } = require('./generated-html-window.cjs');

async function fixture(run) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'omp generated page '));
  const root = path.join(temp, 'selected project');
  const other = path.join(temp, 'outside.html');
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'index.html'), '<h1>Generated site</h1>');
  await fs.mkdir(path.join(root, 'personal-site'));
  await fs.writeFile(path.join(root, 'personal-site', 'index.html'), '<h1>Personal site</h1>');
  await fs.mkdir(path.join(root, 'output website'));
  await fs.writeFile(path.join(root, 'output website', 'index.html'), '<h1>Spaced site</h1>');
  await fs.writeFile(path.join(root, 'theme.css'), 'h1 { color: blue }');
  await fs.writeFile(path.join(root, 'secrets.json'), '{"password":"private"}');
  await fs.writeFile(path.join(root, 'script.js'), 'document.body.textContent = \"must not execute\";');
  await fs.writeFile(other, 'outside');
  try { await run(root, other); } finally { await fs.rm(temp, { recursive: true, force: true }); }
}

test('opens only existing HTML contained in the freshly inspected selected project', async () => {
  await fixture(async root => {
    const target = pathToFileURL(path.join(root, 'index.html')).href;
    let opened;
    const result = await openGeneratedHtmlFromSelection({
      selection: { handle: 'selected' }, target,
      inspect: async selection => {
        assert.deepEqual(selection, { handle: 'selected' });
        return { status: 'ready', root };
      },
      isCurrent: () => true,
      open: async (verifiedRoot, href) => {
        opened = { verifiedRoot, href };
        return readPreviewAsset(verifiedRoot, relativeHtmlPath(verifiedRoot, href));
      },
    });
    assert.equal(result.mime, 'text/html; charset=utf-8');
    assert.match(result.bytes.toString(), /Generated site/);
    assert.deepEqual(opened, { verifiedRoot: root, href: target });
  });
});

test('resolves relative project pages, including dot prefixes and encoded spaces, within the fresh selection', async () => {
  await fixture(async root => {
    for (const [target, expected, heading] of [
      ['./personal-site/index.html', 'personal-site/index.html', 'Personal site'],
      ['output%20website/index.html', 'output website/index.html', 'Spaced site'],
      ['<output website/index.html>', 'output website/index.html', 'Spaced site'],
    ]) {
      const destination = target.startsWith('<') ? target.slice(1, -1) : target;
      let opened;
      const result = await openGeneratedHtmlFromSelection({
        selection: { handle: 'selected' }, target: destination,
        inspect: async () => ({ status: 'ready', root }), isCurrent: () => true,
        open: async (verifiedRoot, href) => {
          opened = { verifiedRoot, href };
          return readPreviewAsset(verifiedRoot, relativeHtmlPath(verifiedRoot, href));
        },
      });
      assert.equal(relativeHtmlPath(root, destination), expected);
      assert.equal(result.mime, 'text/html; charset=utf-8');
      assert.match(result.bytes.toString(), new RegExp(heading));
      assert.deepEqual(opened, { verifiedRoot: root, href: destination });
    }
  });
});

test('refuses stale project selection before opening a page', async () => {
  let opened = false;
  const result = await openGeneratedHtmlFromSelection({
    selection: { handle: 'old' }, target: 'personal-site/index.html',
    inspect: async () => ({ status: 'ready', root: '/tmp' }), isCurrent: () => false,
    open: async () => { opened = true; },
  });
  assert.equal(result.status, 'error');
  assert.equal(opened, false);
});

test('rejects escapes, symlinks, missing pages, and bad URL schemes or extensions', async () => {
  await fixture(async (root, other) => {
    const valid = pathToFileURL(path.join(root, 'index.html')).href;
    assert.equal(relativeHtmlPath(root, valid), 'index.html');
    for (const target of [
      pathToFileURL(other).href, 'file:///etc/passwd', 'file://remotehost/tmp/page.html',
      'https://example.test/page.html', 'javascript:alert(1)', valid.replace('.html', '.txt'), `${valid}?download=1`,
      '../outside.html', './personal-site/../../outside.html', 'personal-site/%2e%2e/index.html',
      'personal-site/%2f..%2findex.html', 'personal-site/index.html?download=1',
      'personal-site/script.js', 'personal-site/theme.css', 'personal-site/secrets.json',
    ]) {
      const relative = relativeHtmlPath(root, target);
      assert.equal(relative ? await readPreviewAsset(root, relative) : null, null, target);
    }
    assert.equal(relativeHtmlPath(root, 'personal-site/escape.html'), 'personal-site/escape.html');
    await fs.symlink(other, path.join(root, 'personal-site', 'escape.html'));
    assert.equal(await readPreviewAsset(root, relativeHtmlPath(root, 'personal-site/escape.html')), null);
    const missing = pathToFileURL(path.join(root, 'missing.html')).href;
    assert.equal(await readPreviewAsset(root, relativeHtmlPath(root, missing)), null);
    await fs.symlink(other, path.join(root, 'escape.html'));
    const escape = pathToFileURL(path.join(root, 'escape.html')).href;
    assert.equal(await readPreviewAsset(root, relativeHtmlPath(root, escape)), null);
  });
});

test('uses a non-file origin, serves descriptor-verified safe assets only, and disables scripts/network', async () => {
  await fixture(async root => {
    let options, requested;
    const handlers = {};
    const child = {
      webContents: {
        session: {
          setPermissionRequestHandler: handler => { handlers.permission = handler; },
          on: (event, handler) => { handlers[event] = handler; },
          webRequest: { onBeforeRequest: (_filter, handler) => { handlers.request = handler; } },
          protocol: { handle: async (name, handler) => { handlers.scheme = name; handlers.serve = handler; } },
        },
        setWindowOpenHandler: handler => { handlers.popup = handler; },
        on: (event, handler) => { handlers[event] = handler; },
      },
      loadURL: async url => { requested = url; },
    };
    const result = await openGeneratedHtmlWindow({
      root, target: './output%20website/index.html',
      BrowserWindow: class { constructor(value) { options = value; return child; } },
    });
    assert.equal(result.status, 'ready');
    assert.equal(options.webPreferences.nodeIntegration, false);
    assert.equal(options.webPreferences.contextIsolation, true);
    assert.equal(options.webPreferences.sandbox, true);
    assert.equal(options.webPreferences.webSecurity, true);
    assert.match(requested, /^omp-preview:\/\/[a-f0-9-]+\/output%20website\/index\.html$/);
    const originUrl = new URL(requested);
    const origin = `${originUrl.protocol}//${originUrl.host}`;
    assert.equal(handlers.scheme, 'omp-preview');
    assert.equal(await new Promise(resolve => handlers.request({ url: requested }, resolve)).then(value => value.cancel), false);
    assert.equal(await new Promise(resolve => handlers.request({ url: 'https://example.test/' }, resolve)).then(value => value.cancel), true);
    assert.deepEqual(handlers.popup(), { action: 'deny' });
    assert.equal(handlers.permission(child.webContents, 'media', answer => assert.equal(answer, false)), undefined);
    let downloadCanceled = false;
    handlers['will-download']({}, { cancel: () => { downloadCanceled = true; } });
    assert.equal(downloadCanceled, true);

    const page = await handlers.serve({ url: requested });
    assert.equal(page.status, 200);
    assert.match(page.headers.get('Content-Security-Policy'), /script-src 'none'/);
    assert.match(await page.text(), /Spaced site/);
    const script = await handlers.serve({ url: `${origin}/script.js` });
    assert.equal(script.status, 404);
    await fs.writeFile(path.join(root, 'oversized.css'), Buffer.alloc(1024 * 1024 + 1));
    assert.equal(await readPreviewAsset(root, 'oversized.css'), null);
    const css = await handlers.serve({ url: `${origin}/theme.css` });
    assert.equal(css.headers.get('Content-Type'), 'text/css; charset=utf-8');
    const secret = await handlers.serve({ url: `${origin}/secrets.json` });
    assert.equal(secret.status, 404);
    assert.doesNotMatch(await secret.text(), /password/);
    const traversal = assetRelative(root, `${origin}/../../outside.html`, originUrl.hostname);
    assert.equal(traversal, 'outside.html', 'normalized traversal remains rooted under the selected project');
    assert.equal((await handlers.serve({ url: `${origin}/outside.html` })).status, 404);
    assert.equal(assetRelative(root, `file://${path.join(root, 'index.html')}`, originUrl.hostname), null);
  });
});
