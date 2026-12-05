const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function port() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const number = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return number;
}

async function connect(url) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let next = 0;
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (!msg.id || !pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  return {
    async send(method, params = {}) {
      const id = ++next;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      ws.send(JSON.stringify({ id, method, params }));
      return result;
    },
    close() { ws.close(); },
  };
}

async function until(action, timeout = 10000) {
  const start = Date.now();
  for (;;) {
    try { const result = await action(); if (result) return result; } catch { /* window starting */ }
    if (Date.now() - start > timeout) throw new Error('Desktop did not reach expected state');
    await new Promise(resolve => setTimeout(resolve, 75));
  }
}

const runUi = process.platform === 'linux' && Boolean(process.env.DISPLAY) &&
  process.env.OMP_DESKTOP_UI_TEST === '1';
test('actual Electron window discovers after GUI PATH changes and updates on rescan',
  { skip: !runUi, timeout: 30000 }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omp desktop window '));
    const electron = require('electron');
    const project = path.resolve(__dirname, '../..');
    const cdport = await port();
    const env = { PATH: '/usr/bin:/bin', HOME: home,
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
      XDG_CACHE_HOME: path.join(home, 'cache'), DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY || '', NO_COLOR: '1' };
    // This is only an isolated development test. The Electron npm binary's setuid
    // helper is not installed by a system package on many Linux workstations.
    const child = spawn(electron, [`--remote-debugging-port=${cdport}`, `--user-data-dir=${path.join(home, 'chrome')}`,
      '--no-sandbox', project], {
      cwd: project, env, stdio: 'ignore',
    });
    let cdp;
    try {
      const target = await until(async () => {
        const response = await fetch(`http://127.0.0.1:${cdport}/json/list`, { signal: AbortSignal.timeout(500) });
        const tabs = await response.json();
        return tabs.find(tab => tab.type === 'page' && tab.url.endsWith('/desktop/renderer/index.html'));
      });
      cdp = await connect(target.webSocketDebuggerUrl);
      const evaluate = async expression => (await cdp.send('Runtime.evaluate', {
        expression, returnByValue: true,
      })).result.value;
      await until(async () => (await evaluate('document.querySelector("#status").textContent')).includes('No OMP CLI found'));
      assert.equal(await evaluate('document.querySelector("#details").hidden'), true);
      const cli = path.join(home, '.local', 'bin', 'omp');
      fs.mkdirSync(path.dirname(cli), { recursive: true });
      fs.writeFileSync(cli, '#!/bin/sh\nprintf "omp/19.4.4\\n"\n', { mode: 0o700 });
      await evaluate('document.querySelector("#rescan").click()');
      await until(async () => (await evaluate('document.querySelector("#status").textContent')) === 'OMP is available');
      assert.equal(await evaluate('document.querySelector("#version").textContent'), '19.4.4');
      assert.equal(await evaluate('document.querySelector("#executable").textContent'), cli);
      assert.equal(await evaluate('document.querySelector("#details").hidden'), false);
      fs.writeFileSync(cli, '#!/bin/sh\nprintf "omp/20.1.0\\n"\n', { mode: 0o700 });
      await evaluate('document.querySelector("#rescan").click()');
      await until(async () => (await evaluate('document.querySelector("#version").textContent')) === '20.1.0');
      assert.equal(fs.existsSync(path.join(home, '.omp')), false);
    } finally {
      cdp?.close();
      if (child.exitCode === null) {
        child.kill();
        await new Promise(resolve => child.once('close', resolve));
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
