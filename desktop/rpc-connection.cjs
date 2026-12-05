const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { profileArgs } = require('./workspace.cjs');

const FRAME_LIMIT = 1024 * 1024;

class RpcConnection {
  constructor(executable, selection, { env = process.env, launch = spawn } = {}) {
    this.executable = executable;
    this.selection = selection;
    this.env = env;
    this.launch = launch;
    this.waiters = [];
    this.buffer = '';
    this.closed = false;
    this.stopping = false;
    this.onClose = () => {};
  }

  waitFor(matches, timeout = 12000) {
    if (this.failure) return Promise.reject(new Error(this.failure));
    if (this.closed) return Promise.reject(new Error('OMP connection closed.'));
    return new Promise((resolve, reject) => {
      const waiter = { matches, resolve, reject };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter(item => item !== waiter);
        reject(new Error('OMP did not respond in time.'));
      }, timeout);
      this.waiters.push(waiter);
    });
  }

  fail(message) {
    this.failure ??= message;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
  }

  frame(frame) {
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
      this.fail('OMP returned an invalid protocol frame.');
      void this.stop();
      return;
    }
    if (frame.type === 'rpc_chunk' ||
        (frame.type === 'extension_ui_request' &&
        !['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'cancel'].includes(frame.method))) {
      this.fail('This OMP startup needs an interactive feature not connected yet. Disconnect and use the CLI.');
      void this.stop();
      return;
    }
    if (frame.type === 'extension_ui_request') return; // Nonblocking presentation or cancelled dialog.
    for (const waiter of this.waiters) {
      if (!waiter.matches(frame)) continue;
      this.waiters = this.waiters.filter(item => item !== waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      break;
    }
  }

  output(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > FRAME_LIMIT && !this.buffer.includes('\n')) {
      this.fail('OMP returned an oversized protocol frame.');
      void this.stop();
      return;
    }
    let line;
    while ((line = this.buffer.indexOf('\n')) !== -1) {
      const record = this.buffer.slice(0, line);
      this.buffer = this.buffer.slice(line + 1);
      if (Buffer.byteLength(record) > FRAME_LIMIT) {
        this.fail('OMP returned an oversized protocol frame.');
        void this.stop();
        return;
      }
      try { this.frame(JSON.parse(record)); }
      catch {
        this.fail('OMP returned an invalid protocol frame.');
        void this.stop();
        return;
      }
    }
  }

  async start() {
    if (typeof this.executable !== 'string' || !path.isAbsolute(this.executable)) {
      throw new Error('Locate an installed OMP CLI first.');
    }
    if (typeof this.selection?.cwd !== 'string' || !path.isAbsolute(this.selection.cwd)) {
      throw new Error('Choose an existing project directory.');
    }
    const profile = profileArgs(this.selection.profile);
    let cwd;
    try { cwd = await fs.realpath(this.selection.cwd); }
    catch { throw new Error('Choose an existing project directory.'); }
    try { if (!(await fs.stat(cwd)).isDirectory()) throw new Error(); }
    catch { throw new Error('Choose an existing project directory.'); }
    this.child = this.launch(this.executable, [...profile, '--mode', 'rpc-ui'], {
      cwd, env: this.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.cwd = cwd;
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.output(chunk));
    // stderr is separate from the protocol and never sent verbatim to the renderer.
    this.stderrSuffix = '';
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      this.missingModel ||= (this.stderrSuffix + chunk).includes('No default model selected');
      this.stderrSuffix = chunk.slice(-25);
    });
    this.child.stdin.on('error', () => this.fail('OMP closed its input before it became ready.'));
    this.child.on('error', () => this.fail('Could not start the installed OMP CLI.'));
    this.child.on('close', () => {
      this.closed = true;
      this.fail(this.missingModel ?
        'No default OMP model is selected in this profile. Configure one with the CLI, then retry.' :
        'OMP connection closed before it became ready.');
      this.onClose(this.stopping ? 'Disconnected from OMP.' : 'OMP connection closed unexpectedly.');
    });
    try {
      const ready = await this.waitFor(frame => frame.type === 'ready');
      if (ready.protocolVersion !== 1) throw new Error('Unsupported OMP RPC protocol version.');
      if (this.stopping || this.closed) throw new Error(this.failure || 'OMP connection closed before it became ready.');
      const response = this.waitFor(frame => frame.type === 'response' && frame.id === 'desktop-state-1');
      this.child.stdin.write(JSON.stringify({ id: 'desktop-state-1', type: 'get_state' }) + '\n');
      const state = await response;
      if (!state.success || state.command !== 'get_state' || typeof state.data?.sessionId !== 'string') {
        throw new Error('OMP could not report its session state.');
      }
      if (this.failure || this.closed) throw new Error(this.failure || 'OMP connection closed before it became ready.');
      return {
        status: 'ready', cwd, protocolVersion: ready.protocolVersion,
        sessionId: state.data.sessionId,
        model: typeof state.data.model?.provider === 'string' && typeof state.data.model?.id === 'string' ?
          `${state.data.model.provider}/${state.data.model.id}` : null,
      };
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop() {
    if (!this.child || this.closed) return;
    if (!this.stopping) {
      this.stopping = true;
      this.child.stdin.end();
    }
    await new Promise(resolve => {
      if (this.closed) return resolve();
      const graceful = setTimeout(() => { if (!this.closed) this.child.kill(); }, 5000);
      const forced = setTimeout(() => { if (!this.closed) this.child.kill('SIGKILL'); }, 7000);
      this.child.once('close', () => {
        clearTimeout(graceful);
        clearTimeout(forced);
        resolve();
      });
    });
  }
}

module.exports = { RpcConnection };
