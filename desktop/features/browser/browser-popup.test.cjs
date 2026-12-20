'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { connect, fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

const APP_HTML = `<!doctype html><meta charset="utf-8"><title>Popup fixture app</title>
<button id="login">Login popup</button>
<button id="unsafe">Unsafe popup</button>
<button id="blank">Blank popup</button>
<p id="state">ready</p>
<script>
document.cookie = 'opener=yes; Path=/';
window.addEventListener('message', event => {
  if (event.origin === location.origin && event.data === 'login-complete') {
    document.cookie = 'session=complete; Path=/';
    document.title = 'LOGIN:' + document.cookie;
    document.getElementById('state').textContent = document.cookie;
  }
});
document.getElementById('login').onclick = () => {
  const popup = window.open('/popup', 'login-popup', 'width=560,height=460');
  document.getElementById('state').textContent = popup ? 'opened' : 'blocked';
};
document.getElementById('unsafe').onclick = () => {
  const popup = window.open('file:///etc/passwd', 'bad-popup');
  document.getElementById('state').textContent = popup ? 'unsafe-opened' : 'unsafe-blocked';
};
document.getElementById('blank').onclick = () => {
  const popup = window.open('', 'blank-popup');
  document.getElementById('state').textContent = popup ? 'blank-opened' : 'blank-blocked';
};
</script>`;

const POPUP_HTML = `<!doctype html><meta charset="utf-8"><title>Popup fixture login</title>
<script>
document.cookie = 'popup=yes; Path=/';
document.title = 'POPUP:' + (window.opener && !window.opener.closed ? 'opener' : 'noopener') + ':' + document.cookie;
</script>`;

function pathOf(url) {
  try { return new URL(url).pathname; } catch { return ''; }
}

test('embedded browser allows sandboxed login popups with shared session and blocks unsafe popups', options, async t => {
  const server = http.createServer((request, response) => {
    if (request.url === '/app') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(APP_HTML);
    } else if (request.url === '/popup' || request.url === '/popup?blank=1') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(POPUP_HTML);
    } else {
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('not found');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const fixture = await createResumeFixture(omp);
  let display, window, appCdp, popupCdp, blankCdp;
  t.after(async () => {
    try { blankCdp?.close(); } catch {}
    try { popupCdp?.close(); } catch {}
    try { appCdp?.close(); } catch {}
    try { await window?.close(); }
    finally {
      try { await display?.close(); }
      finally {
        try { await fixture.close(); }
        finally {
          server.closeAllConnections?.();
          await new Promise(resolve => server.close(() => resolve()));
        }
      }
    }
  });
  const cwd = fixture.project('browser-popup');
  const chat = await fixture.seedChat(cwd, { text: 'Popup fixture anchor' });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({
    ...fixture.env,
    PATH: `${path.dirname(omp)}:${fixture.env.PATH}`,
    OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
  }, { ...display, cwd });
  const evaluate = window.evaluate;
  const listTargets = async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
    .filter(target => target.type === 'page');
  const findTarget = (predicate, timeout) => until(async () => (await listTargets()).find(predicate), timeout);
  const evaluateOn = async (cdp, expression, userGesture = false) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  await until(() => evaluate(`!!${node('#prompt-text')} && !${node('#prompt-text')}.disabled`));
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  await until(() => evaluate(`!!${node(group)}`));
  if (await evaluate(`${node(group)}.getAttribute('aria-expanded') !== 'true'`)) {
    await evaluate(`${node(group)}.click()`);
  }
  const row = `#sessions button[data-session-id=${q(chat.id)}]`;
  await until(() => evaluate(`!!${node(row)}`));
  await evaluate(`${node(row)}.click()`);
  await until(() => evaluate(`${node('#turns')}.textContent.includes('Popup fixture anchor')`));

  await evaluate(`workspacePanels.openBrowser(${q(base + '/app')})`);
  await until(() => evaluate(`${node('#workspace-browser-url')}.value === ${q(base + '/app')}`));
  const appTarget = await findTarget(target => pathOf(target.url) === '/app');
  appCdp = await connect(appTarget.webSocketDebuggerUrl);
  await until(() => evaluateOn(appCdp, `document.getElementById('state')?.textContent === 'ready'`));

  await evaluateOn(appCdp, `${node('#login')}.click()`, true);
  await until(() => evaluateOn(appCdp, `${node('#state')}.textContent === 'opened'`));
  const popupTarget = await findTarget(target => pathOf(target.url) === '/popup');
  popupCdp = await connect(popupTarget.webSocketDebuggerUrl);
  await until(() => evaluateOn(popupCdp, `document.title.startsWith('POPUP:opener:')`));
  const popupCookies = await evaluateOn(popupCdp, 'document.cookie');
  assert.match(popupCookies, /(?:^|; )opener=yes(?:;|$)/, 'popup shares the embedded session');
  assert.match(popupCookies, /(?:^|; )popup=yes(?:;|$)/);
  assert.equal(await evaluateOn(popupCdp,
    `typeof require === 'undefined' && typeof module === 'undefined' && typeof window.ompDesktop === 'undefined'`), true,
    'popup has no Node or desktop bridge access');
  await evaluateOn(popupCdp, `window.opener.postMessage('login-complete', location.origin)`);
  await until(async () => (await evaluateOn(appCdp, 'document.title')).startsWith('LOGIN:'));
  const appCookies = await evaluateOn(appCdp, 'document.cookie');
  assert.match(appCookies, /(?:^|; )session=complete(?:;|$)/, 'opener receives the popup login message');
  assert.match(appCookies, /(?:^|; )popup=yes(?:;|$)/, 'popup cookies are shared with the embedded page');
  assert.equal(pathOf(await evaluateOn(appCdp, 'location.href')), '/app', 'popup did not replace the embedded page');

  await evaluateOn(popupCdp, `location.href = 'file:///etc/passwd'`);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(pathOf(await evaluateOn(popupCdp, 'location.href')), '/popup', 'popup refuses unsafe navigation');

  const beforeUnsafeIds = new Set((await listTargets()).map(target => target.id));
  await evaluateOn(appCdp, `${node('#unsafe')}.click()`, true);
  await until(() => evaluateOn(appCdp, `${node('#state')}.textContent === 'unsafe-blocked'`));
  await new Promise(resolve => setTimeout(resolve, 200));
  const unsafeTargets = await listTargets();
  assert.equal(unsafeTargets.some(target => target.url.includes('/etc/passwd') ||
    !beforeUnsafeIds.has(target.id)), false,
    `unsafe popup is not created: ${JSON.stringify(unsafeTargets.map(target => ({ id: target.id, url: target.url, title: target.title })))}`);

  await evaluateOn(appCdp, `${node('#blank')}.click()`, true);
  await until(() => evaluateOn(appCdp, `${node('#state')}.textContent === 'blank-opened'`));
  const blankTarget = await until(async () => (await listTargets()).find(target => target.url === 'about:blank'));
  blankCdp = await connect(blankTarget.webSocketDebuggerUrl);
  assert.equal(await evaluateOn(blankCdp, 'Boolean(window.opener) && !window.opener.closed'), true,
    'about:blank popup retains its opener');
  await evaluateOn(blankCdp, `location.href = ${q(base + '/popup?blank=1')}`);
  await until(async () => pathOf(await evaluateOn(blankCdp, 'location.href')) === '/popup');
  await until(() => evaluateOn(blankCdp, `document.title.startsWith('POPUP:opener:')`));
  await evaluateOn(blankCdp, 'window.close()');
  await until(async () => !(await listTargets()).some(target => target.id === blankTarget.id));
  blankCdp.close();
  blankCdp = undefined;

  await window.evaluate('workspaceBrowserPanel.close()');
  await until(async () => !(await listTargets()).some(target => target.id === popupTarget.id),
    10000);
  popupCdp.close();
  popupCdp = undefined;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await listTargets()).some(target => pathOf(target.url) === '/popup'), false,
    'closing the workspace browser closes its popups');
});
