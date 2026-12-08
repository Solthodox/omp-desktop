const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_WRITE = 1024 * 1024;
const MAX_ARGS = 256;
const MAX_ARG_LENGTH = 32 * 1024;
const MAX_ENV_ENTRIES = 4096;
const MAX_ENV_LENGTH = 128 * 1024;
const PACKAGED_BROKER = process.resourcesPath && path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop', 'features', 'chat', 'interactive', 'pty-broker.py');
const BROKER = PACKAGED_BROKER && fs.existsSync(PACKAGED_BROKER) ? PACKAGED_BROKER : path.join(__dirname, 'pty-broker.py');

function checkedWrite(stream, value, onError, limit = MAX_WRITE, acknowledge = false) {
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  if (buffer.length > limit) throw new RangeError('PTY write exceeds the bounded input size');
  if (stream.destroyed || stream.writableEnded) return false;
  try {
    return stream.write(buffer) || acknowledge;
  } catch (error) {
    onError(error);
    return false;
  }
}

async function createPtyTransport({ executable, cwd, args = [], env = process.env, rows = 24, cols = 80 }) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new TypeError('executable must be an absolute path');
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new TypeError('cwd must be an absolute path');
  const [binary, directory] = await Promise.all([fs.promises.stat(executable), fs.promises.stat(cwd)]);
  await fs.promises.access(executable, fs.constants.X_OK);
  if (!binary.isFile() || !directory.isDirectory()) throw new TypeError('executable and cwd must be verified file-system paths');
  if (!Array.isArray(args) || args.length > MAX_ARGS || args.some(arg => typeof arg !== 'string' || arg.length > MAX_ARG_LENGTH)) {
    throw new TypeError('invalid CLI arguments');
  }
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new TypeError('env must be an environment object');
  const entries = Object.entries(env);
  if (entries.length > MAX_ENV_ENTRIES || entries.some(([key, value]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > MAX_ENV_LENGTH)) {
    throw new TypeError('invalid CLI environment');
  }
  if (!Number.isInteger(rows) || rows < 1 || rows > 1000 || !Number.isInteger(cols) || cols < 1 || cols > 1000) {
    throw new RangeError('invalid terminal size');
  }
  const brokerEnv = Object.fromEntries(entries);
  if (!brokerEnv.PATH) brokerEnv.PATH = '/usr/bin:/bin';
  // This PTY is rendered by xterm.js, regardless of the GUI launcher's TERM.
  brokerEnv.TERM = 'xterm-256color';
  const broker = spawn('/usr/bin/python3', ['-I', BROKER, executable, cwd, String(rows), String(cols), JSON.stringify(args)], {
    cwd: path.dirname(BROKER), env: brokerEnv,
    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  let spawnError;
  const exited = new Promise(resolve => {
    broker.once('error', error => {
      spawnError = error;
      resolve({ code: null, signal: null, error });
    });
    broker.once('close', (code, signal) => resolve({ code, signal, ...(spawnError ? { error: spawnError } : {}) }));
  });
  let resolveStreamFailure;
  const streamFailure = new Promise(resolve => { resolveStreamFailure = resolve; });
  let streamFailed = false;
  for (const [channel, stream] of [
    ['stdout', broker.stdout],
    ['stderr', broker.stderr],
    ['sideband', broker.stdio[4]],
  ]) {
    stream.on('error', error => {
      if (streamFailed) return;
      streamFailed = true;
      resolveStreamFailure({ channel, code: error.code || 'IO_ERROR', error });
    });
  }
  let resolveWriteFailure;
  let writeFailed = false;
  const writeFailure = new Promise(resolve => { resolveWriteFailure = resolve; });
  const recordWriteFailure = (channel, error) => {
    if (writeFailed) return;
    writeFailed = true;
    resolveWriteFailure({ channel, code: error.code || 'IO_ERROR', error });
  };
  const channels = { terminalInput: 6, sidebandInput: 3, resizeControl: 5 };
  for (const [channel, fd] of Object.entries(channels)) {
    broker.stdio[fd].on('error', error => recordWriteFailure(channel, error));
  }
  const write = value => checkedWrite(broker.stdio[channels.terminalInput], value,
    error => recordWriteFailure('terminalInput', error));
  const writeSideband = (value, limit) => checkedWrite(broker.stdio[channels.sidebandInput], value,
    error => recordWriteFailure('sidebandInput', error), limit, true);
  const writeControl = value => checkedWrite(broker.stdio[channels.resizeControl], value,
    error => recordWriteFailure('resizeControl', error));
  let closed;
  return {
    stdout: broker.stdout,
    stderr: broker.stderr,
    sideband: broker.stdio[4],
    write,
    writeSideband,
    resize(nextCols, nextRows) {
      if (!Number.isInteger(nextCols) || nextCols < 1 || nextCols > 1000 || !Number.isInteger(nextRows) || nextRows < 1 || nextRows > 1000) return false;
      return writeControl(Buffer.from(`R${nextCols},${nextRows}\n`));
    },
    exited,
    streamFailure,
    writeFailure,
    close() {
      if (closed) return closed;
      closed = (async () => {
        for (const fd of [3, 5, 6]) if (!broker.stdio[fd].destroyed && !broker.stdio[fd].writableEnded) broker.stdio[fd].end();
        if (broker.exitCode === null && broker.signalCode === null) {
          broker.kill('SIGTERM');
          const timer = setTimeout(() => broker.kill('SIGKILL'), 1500);
          timer.unref();
          await exited;
          clearTimeout(timer);
        }
      })();
      return closed;
    },
  };
}

module.exports = { createPtyTransport };
