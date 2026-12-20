const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function port() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const number = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return number;
}

async function connect(url, observeEvent) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let next = 0, closed = false;
  const failPending = error => {
    closed = true;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  ws.onmessage = event => {
    const msg = JSON.parse(event.data);
    if (!msg.id) { observeEvent?.(msg); return; }
    if (!pending.has(msg.id)) return;
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onclose = () => failPending(new Error('Desktop CDP target closed.'));
  ws.onerror = () => failPending(new Error('Desktop CDP target failed.'));
  return {
    async send(method, params = {}) {
      if (closed || ws.readyState !== WebSocket.OPEN) throw new Error('Desktop CDP target closed.');
      const id = ++next;
      const result = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
      try { ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { pending.get(id)?.reject(error); pending.delete(id); }
      return result;
    },
    close() { failPending(new Error('Desktop CDP target closed.')); ws.close(); },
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
async function fixtureWindow(env, { DISPLAY = process.env.DISPLAY, XAUTHORITY = process.env.XAUTHORITY || '',
  binary, entrypoint, cwd = env.HOME } = {}, observeLog) {
  const root = path.resolve(__dirname, '../../..');
  if (!path.isAbsolute(cwd)) throw new Error('Choose an absolute fixture launch directory.');
  const number = await port();
  const executable = binary ?? process.env.OMP_DESKTOP_TEST_BINARY;
  const appPath = entrypoint ? path.resolve(root, entrypoint) : executable ? null : path.resolve(root, '.');
  const child = spawn(executable ?? require('electron'), [`--remote-debugging-port=${number}`,
    `--user-data-dir=${path.join(env.HOME, 'electron')}`,
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(appPath ? [appPath] : [])], {
    cwd, env: { ...env, DISPLAY, XAUTHORITY }, stdio: observeLog ? ['ignore', 'pipe', 'pipe'] : 'ignore',
  });
  if (observeLog) {
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', text => observeLog(text));
    }
  }
  const exited = new Promise(resolve => child.once('close', resolve));
  let cdp;
  async function close() {
    cdp?.close();
    child.kill();
    // A modal GTK/portal chooser may outlive a failed UI assertion.
    const force = setTimeout(() => child.kill('SIGKILL'), 4000);
    try { await exited; } finally { clearTimeout(force); }
  }
  const events = [];
  try {
    const target = await until(async () => (await (await fetch(`http://127.0.0.1:${number}/json/list`)).json())
      .find(item => item.type === 'page' && item.url.endsWith('/desktop/features/workspace/renderer/index.html')));
    cdp = await connect(target.webSocketDebuggerUrl, msg => {
      if (msg.method === 'Page.javascriptDialogOpening') {
        events.push({ method: msg.method, type: msg.params?.type, message: String(msg.params?.message || '').slice(0, 256) });
        if (events.length > 32) events.shift();
      } else if (msg.method === 'Page.fileChooserOpened') {
        events.push({ method: msg.method, backendNodeId: msg.params?.backendNodeId });
        if (events.length > 32) events.shift();
      }
      if (observeLog && (msg.method === 'Log.entryAdded' || msg.method === 'Runtime.consoleAPICalled' ||
          msg.method === 'Runtime.exceptionThrown')) observeLog(JSON.stringify(msg.params));
    });
    if (observeLog) await Promise.all([cdp.send('Runtime.enable'), cdp.send('Log.enable')]);
    const evaluate = async expression => {
      const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      return result.value;
    };
    return { pid: child.pid, debugPort: number, cdp, evaluate, events, close };
  } catch (error) { await close(); throw error; }
}

module.exports = { port, connect, until, fixtureWindow };
