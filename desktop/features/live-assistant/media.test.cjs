'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { test } = require('node:test');

function worklets() {
  const processors = new Map();
  const context = {
    ArrayBuffer, Int16Array,
    AudioWorkletProcessor: class {
      constructor() { this.messages = []; this.port = { postMessage: data => this.messages.push(data) }; }
    },
    registerProcessor(name, Class) { processors.set(name, Class); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'renderer', 'audio-worklet.js'), 'utf8'), context);
  return processors;
}

test('16 kHz mono capture writes exactly 640 PCM bytes per 20 ms and drops muted partial audio', () => {
  const Capture = worklets().get('omp-mic');
  const mic = new Capture();
  const capture = (count, value) => mic.process([[new Float32Array(count).fill(value)]]);
  mic.port.onmessage({ data: true });
  capture(128, 0.5);
  capture(192, -1);
  assert.equal(mic.messages.length, 1);
  const pcm = mic.messages[0];
  assert.equal(pcm.byteLength, 640);
  assert.equal(new DataView(pcm).getInt16(0, true), 16383);
  assert.equal(new DataView(pcm).getInt16(638, true), -32768);
  capture(319, 1);
  mic.port.onmessage({ data: false });
  capture(320, 1);
  mic.port.onmessage({ data: true });
  capture(1, 1);
  assert.equal(mic.messages.length, 1);
});

test('playback primes, drains a short tail and never resumes flushed samples', () => {
  const Playback = worklets().get('omp-speech');
  const player = new Playback();
  const send = data => player.port.onmessage({ data });
  function render() {
    const output = new Float32Array(128);
    player.process([], [[output]]);
    return output;
  }
  const queue = length => send(new Int16Array(length).fill(16384).buffer);
  queue(959);
  assert.equal(render()[0], 0);
  queue(1);
  assert.equal(render()[0], 0.5);
  send('duck');
  assert.ok(Math.abs(render()[0] - 0.06) < 0.001);
  send('flush');
  send('restore');
  assert.ok(render().every(value => value === 0));
  queue(3);
  send('final');
  const tail = render();
  assert.equal(tail[2], 0.5);
  assert.equal(tail[3], 0);
  assert.ok(render().every(value => value === 0));
  queue(72001);
  assert.ok(player.messages.some(message => message.type === 'overflow'));
});

test('isolated Electron grants only Gemini mic and streams real worklet packets to an injected transport',
  { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 25000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp media fixture '));
    const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root };
    let display;
    try {
      display = await privateDisplay(root, env);
      const script = path.join(root, 'fixture.cjs');
      fs.writeFileSync(script, `
        const { once } = require('node:events');
        const assert = require('node:assert/strict');
        const { app, BrowserWindow, ipcMain, screen, desktopCapturer, MessageChannelMain } = require('electron');
        const { createCallHost } = require(${JSON.stringify(path.join(__dirname, 'call-host.cjs'))});
        app.commandLine.appendSwitch('use-fake-device-for-media-stream');
        app.commandLine.appendSwitch('mute-audio');
        app.on('window-all-closed', () => {});
        app.whenReady().then(async () => {
          let micDone, offered = 0, disconnected = 0;
          const pcm = new Promise(resolve => { micDone = resolve; });
          const model = { provider: 'fixture', id: 'test' };
          const writer = { target: { id: 'fixture' }, model, revision: 0, verifiedRevision: 0 };
          const host = createCallHost({
            BrowserWindow, ipcMain, screen, desktopCapturer, MessageChannelMain,
            dialog: { showMessageBox: async () => ({ response: 1 }) },
            geminiConnection: callback => ({
              async start() {},
              setSharing() {},
              sendAudio(bytes) {
                if (++offered !== 3) return true;
                micDone(bytes.length);
                callback({ type: 'audio', pcm: Buffer.alloc(2400) });
                callback({ type: 'generationComplete' });
                return true;
              },
              close() { disconnected++; },
              endAudio() {},
            }),
          });
          await host.open({ writer, contents: { isDestroyed: () => false }, generation: 1, sessionId: 'fixture', current: () => true, showMain() {} });
          const win = BrowserWindow.getAllWindows()[0];
          if (!win.isVisible()) await once(win, 'ready-to-show');
          const evaluate = source => win.webContents.executeJavaScript(source, true);
          assert.equal(await evaluate('navigator.mediaDevices.getUserMedia({audio:true}).then(() => true, () => false)'), false);
          const start = await evaluate('window.ompCall.startGemini()');
          assert.equal(start.status, 'ready', start.message);
          assert.equal(await pcm, 640);
          assert.equal(await evaluate('navigator.mediaDevices.getUserMedia({video:true}).then(() => true, () => false)'), false);
          assert.equal((await evaluate('window.ompCall.mute(true)')).muted, true);
          assert.equal((await evaluate('window.ompCall.end()')).status, 'ended');
          assert.equal(disconnected, 1);
          assert.equal(await evaluate('navigator.mediaDevices.getUserMedia({audio:true}).then(() => true, () => false)'), false);
          await host.shutdown();
          app.exit(0);
        }).catch(err => { console.error(err); app.exit(1); });
      `);
      await promisify(execFile)(require('electron'), ['--no-sandbox', `--user-data-dir=${path.join(root, 'profile')}`, script], {
        cwd: root, env: { ...env, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY,
          DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, timeout: 20000,
      });
    } finally {
      await display?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
