const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { profileArgs } = require('./workspace.cjs');
const { RpcFrameDecoder, MAX_PHYSICAL, MAX_LOGICAL } = require('./rpc-frame.cjs');
const { validatePngImages } = require('./image-input.cjs');

class RpcConnection {
  constructor(executable, selection, { env = process.env, launch = spawn } = {}) {
    this.executable = executable;
    this.selection = selection;
    this.env = env;
    this.launch = launch;
    this.waiters = [];
    this.decoder = new RpcFrameDecoder();
    this.maxPhysical = MAX_PHYSICAL;
    this.buffer = '';
    this.closed = false;
    this.stopping = false;
    this.onClose = () => {};
    this.onTurn = () => {};
    this.nextRequest = 0;
    this.activeTurn = null;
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
    if (this.activeTurn) {
      this.onTurn({ kind: 'error', message });
      this.activeTurn = null;
    }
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
    if (frame.type === 'rpc_frame_error') {
      this.fail('OMP could not deliver a complete RPC frame. The connection was closed.');
      void this.stop();
      return;
    }
    if (frame.type === 'extension_ui_request' &&
        !['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'cancel'].includes(frame.method)) {
      this.fail('OMP requested a dialog this preview cannot render. The connection was closed.');
      void this.stop();
      return;
    }
    if (frame.type === 'extension_ui_request') return; // Nonblocking presentation or cancelled dialog.
    if (frame.type === 'response' && frame.command === 'negotiate_protocol' &&
        frame.id === 'desktop-protocol-1' && frame.success === true &&
        frame.data?.protocolVersion === 2) this.decoder.version = 2;
    for (const waiter of this.waiters) {
      if (!waiter.matches(frame)) continue;
      this.waiters = this.waiters.filter(item => item !== waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      break;
    }
    this.turnFrame(frame);
  }

  turnFrame(frame) {
    const turn = this.activeTurn;
    if (!turn) return;
    if (frame.type === 'message_update' && frame.message?.role === 'assistant' &&
        frame.assistantMessageEvent?.type === 'text_delta' &&
        typeof frame.assistantMessageEvent.delta === 'string' && typeof frame.messageId === 'string') {
      this.onTurn({ kind: 'delta', messageId: frame.messageId, text: frame.assistantMessageEvent.delta });
    }
    if (frame.type === 'message_end' && frame.message?.role === 'assistant' &&
        typeof frame.messageId === 'string' && Array.isArray(frame.message.content)) {
      const text = frame.message.content.filter(block => block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text).join('');
      this.onTurn({ kind: 'message', messageId: frame.messageId, text });
    }
    if (frame.type === 'prompt_result' && frame.id === turn.id) {
      turn.status = frame.status;
      turn.errorHint = frame.status === 'error' ?
        frame.error?.code === 'cost_cap' ? 'OMP session cost cap reached.' :
          Number.isInteger(frame.error?.httpStatus) && frame.error.httpStatus >= 100 &&
          frame.error.httpStatus <= 599 ?
            `Model request failed (HTTP ${frame.error.httpStatus}). Check the selected model and provider endpoint.` :
            'OMP model request failed. Check the selected model and provider endpoint.' : null;
      this.onTurn({ kind: 'result', status: frame.status, settled: frame.sessionSettled === true,
        errorHint: turn.errorHint });
      if (frame.sessionSettled === true || frame.agentInvoked === false) this.activeTurn = null;
    }
    if (frame.type === 'session_settled' && turn.status) {
      this.activeTurn = null;
      this.onTurn({ kind: 'settled', status: turn.status, errorHint: turn.errorHint });
    }
  }

  output(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > this.maxPhysical && !this.buffer.includes('\n')) {
      this.fail('OMP returned an oversized protocol frame.');
      void this.stop();
      return;
    }
    let line;
    while ((line = this.buffer.indexOf('\n')) !== -1) {
      const record = this.buffer.slice(0, line);
      this.buffer = this.buffer.slice(line + 1);
      if (Buffer.byteLength(record) + 1 > this.maxPhysical) {
        this.fail('OMP returned an oversized protocol frame.');
        void this.stop();
        return;
      }
      try {
        const frame = this.decoder.push(JSON.parse(record));
        if (frame) this.frame(frame);
      }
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
    if (this.selection.textOnly !== undefined && typeof this.selection.textOnly !== 'boolean') {
      throw new Error('Choose a valid connection mode.');
    }
    this.textOnly = this.selection.textOnly === true;
    let cwd;
    try { cwd = await fs.realpath(this.selection.cwd); }
    catch { throw new Error('Choose an existing project directory.'); }
    try { if (!(await fs.stat(cwd)).isDirectory()) throw new Error(); }
    catch { throw new Error('Choose an existing project directory.'); }
    this.child = this.launch(this.executable, [...profile, '--mode', 'rpc-ui', ...(this.textOnly ? ['--no-tools'] : [])], {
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
      if (Array.isArray(ready.supportedProtocolVersions) && ready.supportedProtocolVersions.includes(2)) {
        if (!Number.isSafeInteger(ready.maxFrameBytes) || ready.maxFrameBytes > MAX_PHYSICAL ||
            ready.maxFrameBytes < 1024 || !Number.isSafeInteger(ready.maxReassembledFrameBytes) ||
            ready.maxReassembledFrameBytes > MAX_LOGICAL ||
            ready.maxReassembledFrameBytes < ready.maxFrameBytes) {
          throw new Error('OMP advertised unsupported RPC transport limits.');
        }
        this.maxPhysical = ready.maxFrameBytes;
        this.decoder.frameLimit = ready.maxFrameBytes;
        this.decoder.maxLogical = ready.maxReassembledFrameBytes;
        const response = this.waitFor(frame => frame.type === 'response' && frame.id === 'desktop-protocol-1');
        this.child.stdin.write(JSON.stringify({
          id: 'desktop-protocol-1', type: 'negotiate_protocol', protocolVersion: 2,
        }) + '\n');
        const result = await response;
        if (!result.success || result.command !== 'negotiate_protocol' || this.decoder.version !== 2) {
          throw new Error('OMP advertised RPC v2 but did not negotiate it.');
        }
      }
      const response = this.waitFor(frame => frame.type === 'response' && frame.id === 'desktop-state-1');
      this.child.stdin.write(JSON.stringify({ id: 'desktop-state-1', type: 'get_state' }) + '\n');
      const state = await response;
      if (!state.success || state.command !== 'get_state' || typeof state.data?.sessionId !== 'string') {
        throw new Error('OMP could not report its session state.');
      }
      if (this.failure || this.closed) throw new Error(this.failure || 'OMP connection closed before it became ready.');
      this.sessionFile = typeof state.data.sessionFile === 'string' ? state.data.sessionFile : null;
      this.toolCount = Array.isArray(state.data.dumpTools) ? state.data.dumpTools.length : null;
      return {
        status: 'ready', cwd, protocolVersion: this.decoder.version,
        textOnly: this.textOnly,
        sessionId: state.data.sessionId,
        model: typeof state.data.model?.provider === 'string' && typeof state.data.model?.id === 'string' ?
          `${state.data.model.provider}/${state.data.model.id}` : null,
      };
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async prompt(message, images) {
    if (!this.textOnly) throw new Error('Enable text-only preview before connecting to send a prompt.');
    if (this.closed || this.failure || this.stopping) throw new Error('Connect to OMP before sending a prompt.');
    if (this.activeTurn) throw new Error('Wait for this reply to settle before sending another prompt.');
    const validatedImages = validatePngImages(images);
    if (typeof message !== 'string' || (!message.trim() && !validatedImages?.length) || message.length > 10000 ||
        /^[\/!$^@]/.test(message.trimStart()) || /(^|\s)@\S/.test(message)) {
      throw new Error('Enter plain text (no slash commands, shell shortcuts or file mentions; max 10000 characters).');
    }
    const id = `desktop-prompt-${++this.nextRequest}`;
    this.activeTurn = { id, status: null };
    const response = this.waitFor(frame => frame.type === 'response' && frame.id === id, 30000);
    const command = { id, type: 'prompt', message };
    if (validatedImages?.length) command.images = validatedImages;
    this.child.stdin.write(JSON.stringify(command) + '\n');
    try {
      const admitted = await response;
      if (!admitted.success || admitted.command !== 'prompt') {
        this.activeTurn = null;
        throw new Error('OMP did not accept that prompt.');
      }
      if (admitted.data?.agentInvoked === false) {
        this.activeTurn = null;
        throw new Error('OMP handled the input locally; no model turn started.');
      }
      if (this.activeTurn?.id === id && !this.activeTurn.status) this.onTurn({ kind: 'admitted' });
      return { status: 'admitted' };
    } catch (error) {
      if (this.activeTurn?.id === id) this.activeTurn = null;
      throw error;
    }
  }

  async abortTurn() {
    if (!this.activeTurn || this.closed || this.stopping) return { status: 'idle' };
    const id = `desktop-abort-${++this.nextRequest}`;
    const response = this.waitFor(frame => frame.type === 'response' && frame.id === id);
    this.child.stdin.write(JSON.stringify({ id, type: 'abort' }) + '\n');
    const result = await response;
    if (!result.success || result.command !== 'abort') throw new Error('OMP could not abort this reply.');
    return { status: 'aborting' };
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
