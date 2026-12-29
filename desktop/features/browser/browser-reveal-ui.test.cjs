'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

if (process.versions.electron) {
  void runElectron().then(() => require('electron').app.exit(0), error => {
    console.error(error.stack);
    require('electron').app.exit(1);
  });
} else {
  test('existing Browser guest paints above a reactivated chat, preserves form/page and handles pending subresources',
    { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 45000 }, async t => {
      // Private X11, session bus, HOME and Chromium storage; screenshot only the
      // synthetic fixture. Never drive the workstation's real display or account.
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-browser-reveal-'));
      const env = { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8',
        XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
        XDG_RUNTIME_DIR: path.join(home, 'run') };
      await fs.mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
      let display;
      t.after(async () => {
        try { await display?.close(); }
        finally { await fs.rm(home, { recursive: true, force: true, maxRetries: 4 }); }
      });
      display = await privateDisplay(home, env);
      try {
        const { stdout } = await promisify(execFile)(require('electron'),
          ['--no-sandbox', '--disable-background-networking', '--user-data-dir=' + path.join(home, 'profile'), __filename],
          { env: { ...env, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY,
            DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, cwd: home, timeout: 35000, maxBuffer: 256 * 1024 });
        t.diagnostic(stdout.trim());
      } catch (error) {
        throw Error(error.stderr || error.message, { cause: error });
      }
    });
}

async function runElectron() {
  const { app, BrowserWindow, WebContentsView, nativeImage, webContents } = require('electron');
  const http = require('node:http');
  const { createWorkspaceBrowserHost } = require('./browser-host.cjs');
  const { createChatWindows } = require('../workspace/chat-windows.cjs');
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(predicate, message) {
    const deadline = Date.now() + 5000;
    do { if (await predicate()) return; await sleep(75); } while (Date.now() < deadline);
    throw new Error(message);
  }
  await app.whenReady();
  const window = new BrowserWindow({ show: false, x: 0, y: 0, width: 800, height: 600, frame: false });
  const browserHost = createWorkspaceBrowserHost({ window, getPrefs: () => ({ persistSessions: false }) });
  const chatWindows = createChatWindows();
  let mainRequests = 0, stalledImage;
  const site = http.createServer((req, res) => {
    if (req.url === '/slow.png') { stalledImage = res; return; }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    if (req.url.startsWith('/initial')) mainRequests++;
    res.end('<title>Synthetic page</title><style>body{background:rgb(19,202,71)}</style><h1 style="position:fixed;top:0">Fixture marker</h1><input id="note" value="unsent"><div style="height:1200px"></div>' +
      (req.url.startsWith('/slow') ? '<img src="/slow.png">' : ''));
  });
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + site.address().port;
  try {
    const scope = { profileScopeKey: () => 'fixture-profile' };
    async function addChat(id, color) {
      const view = new WebContentsView({ webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
      view.setVisible(false);
      chatWindows.register(view, target => target.id === id, () => browserHost.invalidate(view.webContents), window,
        () => {}, () => browserHost.invalidate(view.webContents), null, scope);
      await view.webContents.loadURL('data:text/html,' + encodeURIComponent('<style>body{background:' + color + '}</style>'));
      return view;
    }
    // The foreground chat exists before Dot creates its hidden page; the owner
    // chat is retained without attaching its full-window renderer to the window.
    const first = await addChat('first', 'rgb(10,35,200)');
    await until(() => chatWindows.active === first, 'First chat did not activate');
    const owner = await addChat('owner', 'rgb(10,35,200)');
    const box = { x: 360, y: 100, width: 400, height: 450 };
    const nav = await browserHost.runManualBrowserAction('owner', { action: 'navigate', url: origin + '/initial?secret=PRIVATE' }, { current: () => true });
    assert.equal(nav.status, 'accepted');
    const guest = webContents.getAllWebContents().find(w => w.getURL().startsWith(origin + '/initial'));
    assert.ok(guest);
    const guestId = guest.id;
    await guest.executeJavaScript("document.querySelector('#note').value='PRESERVE_ME'; window.scrollTo(0,300)");
    const before = await guest.executeJavaScript('window.scrollY');
    const delegated = await browserHost.runAgentAction('owner', { action: 'snapshot' }, false, { assistant: true, current: () => true });
    assert.match(delegated.ariaTree, /Fixture marker/);

    const activate = (from, to) => chatWindows.activateExisting(from, to, 'fixture-profile', () => true, AbortSignal.timeout(5000));
    assert.equal((await activate(first, owner)).status, 'activated');
    let lease = 1;
    const bind = () => browserHost.bind(owner.webContents, 'owner', lease, () => chatWindows.active === owner, () => true, origin + '/initial?secret=PRIVATE');
    assert.equal(bind().browserState.instance, nav.browserInstance);
    assert.equal(browserHost.layout(owner.webContents, lease, nav.browserInstance, box).status, 'shown');
    const pixel = () => {
      // The Native WebContentsView is separate from the workspace CDP surface;
      // a compositor screenshot (rather than its DOM) verifies actual stacking.
      const png = require('node:child_process').execFileSync('import', ['-window', 'root', 'png:-'], { maxBuffer: 10 * 1024 * 1024 });
      const image = nativeImage.createFromBuffer(png);
      const imageWidth = image.getSize().width;
      const { x, y } = window.getBounds();
      const i = ((y + 300) * imageWidth + x + 550) * 4;
      const [b, g, r] = image.toBitmap().subarray(i, i + 3);
      return { r, g, b };
    };
    const painted = () => { const c = pixel(); return c.g > 160 && c.r < 70 && c.b < 120; };
    await until(painted, 'Embedded Browser reports shown, but foreground chat covers its green pixels: ' + JSON.stringify(window.contentView.children.map(v => v.webContents?.id)));
    console.log('Initial reveal green pixels:', pixel());
    // Verify ordinary retained chat switch, stale renderer lease refusal and
    // exact WebContents identity. The page must never be reloaded to repair paint.
    assert.equal((await activate(owner, first)).status, 'activated');
    assert.equal(browserHost.layout(owner.webContents, lease, nav.browserInstance, box).status, 'unavailable');
    assert.equal((await activate(first, owner)).status, 'activated');
    lease++;
    assert.equal(bind().browserState.instance, nav.browserInstance);
    assert.equal(browserHost.layout(owner.webContents, lease, nav.browserInstance, box).status, 'shown');
    await until(painted, 'Reactivated Browser failed to paint');
    assert.equal(guest.id, guestId);
    assert.equal(mainRequests, 1);
    assert.equal(await guest.executeJavaScript("document.querySelector('#note').value"), 'PRESERVE_ME');
    assert.equal(await guest.executeJavaScript('window.scrollY'), before);
    assert.equal((await guest.executeJavaScript('location.href')), origin + '/initial?secret=PRIVATE');
    console.log('Retained Browser reused guest ID, single navigation, unsent input and scroll position.');
    // Delegated native summary must describe the actual page; no query strings,
    // live form values or mutable reference handles cross the read-only boundary.
    assert.equal(delegated.url, origin + '/initial');
    assert.ok(delegated.viewport.width > 0 && delegated.viewport.height > 0);
    assert.equal(delegated.refCount, 0);
    assert.doesNotMatch(JSON.stringify(delegated), /PRIVATE|PRESERVE_ME/);

    let domReady = false;
    guest.once('dom-ready', () => { domReady = true; });
    const slow = browserHost.navigate(owner.webContents, lease, origin + '/slow');
    await until(() => Boolean(stalledImage), 'Fixture subresource request did not reach server');
    await until(() => domReady, 'Main document did not reach DOMReady');
    await until(painted, 'Main page did not paint while subresource was outstanding');
    const during = bind().browserState;
    assert.equal(during.loading, false, 'A stalled subresource after DOM ready must not leave the main-document spinner active');
    assert.equal(browserHost.layout(owner.webContents, lease, nav.browserInstance, box).status, 'shown');
    stalledImage.end();
    assert.equal((await slow).status, 'ready');
    console.log('Spinner settled at main DOM ready while a resource was still pending; no reload.');
  } finally {
    browserHost.shutdown();
    await chatWindows.closeAll();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    window.destroy();
  }
}
