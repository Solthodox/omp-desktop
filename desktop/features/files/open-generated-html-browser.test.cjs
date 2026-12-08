const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openGeneratedHtmlInBrowser, closeGeneratedHtmlBrowsers } = require('./open-generated-html-browser.cjs');

async function fixture(run) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'omp browser page '));
  const root = path.join(temp, 'project');
  await fs.mkdir(path.join(root, 'nested'), { recursive: true });
  await fs.writeFile(path.join(root, 'nested', 'index.html'),
    '<!doctype html><script>window.pwned=1</script><link rel="stylesheet" href="../site.css"><h1>Scoped page</h1>');
  await fs.writeFile(path.join(root, 'site.css'), 'h1 { color: blue }');
  await fs.writeFile(path.join(temp, 'secret.txt'), 'outside project');
  try { await run(root, temp); } finally {
    closeGeneratedHtmlBrowsers();
    await fs.rm(temp, { recursive: true, force: true });
  }
}

test('opens a bounded, project-scoped browser URL and rejects traversal and stale selections', async () => {
  await fixture(async (root, temp) => {
    let opened;
    let current = true;
    const shell = { async openExternal(value) { opened = value; } };
    const result = await openGeneratedHtmlInBrowser({ root, target: 'nested/index.html', shell, isCurrent: () => current });
    assert.equal(result.status, 'ready');
    assert.match(opened, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9-]+\/nested\/index\.html$/);
    assert.doesNotMatch(opened, /^file:/);
    const page = await fetch(opened);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'none'/);
    assert.match(page.headers.get('content-security-policy'), /connect-src 'none'/);
    assert.equal((await page.text()).includes('<script>window.pwned=1</script>'), true);
    const stylesheet = await fetch(new URL('../site.css', opened));
    assert.equal(stylesheet.status, 200);
    assert.match(await stylesheet.text(), /color: blue/);
    const token = new URL(opened).pathname.split('/')[1];
    const escape = await fetch(`http://127.0.0.1:${new URL(opened).port}/${token}/%2e%2e/secret.txt`);
    assert.equal(escape.status, 404);
    const other = await fetch(`http://127.0.0.1:${new URL(opened).port}/${token}/secret.txt`);
    assert.equal(other.status, 404);
    current = false;
    assert.equal((await fetch(opened)).status, 404);
    let attempted = false;
    const rejected = await openGeneratedHtmlInBrowser({ root, target: path.join(temp, 'secret.txt'),
      shell: { openExternal() { attempted = true; } } });
    assert.equal(rejected.status, 'error');
    assert.equal(attempted, false);
  });
});
