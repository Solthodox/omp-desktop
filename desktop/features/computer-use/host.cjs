'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const ALLOWED_STATES = new Set(['off', 'unavailable', 'ready', 'observing', 'controlling', 'stopped']);
const ALLOWED_INBOUND = new Set(['ready', 'begin', 'call', 'cancel', 'end']);
const MAX_WRITERS = 16;

function safeText(value, limit = 240) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textRefusal(message, limit = 400) {
  return {
    content: [{ type: 'text', text: `Linux Computer Use refused: ${safeText(message, limit) || 'request was not permitted.'}` }],
    isError: true,
  };
}

function textError(message, limit = 400) {
  return {
    content: [{ type: 'text', text: `Linux Computer Use error: ${safeText(message, limit) || 'request failed.'}` }],
    isError: true,
  };
}

function resolvePluginDir(pluginDir) {
  if (typeof pluginDir === 'string' && path.isAbsolute(pluginDir)) return pluginDir;
  const local = path.join(__dirname, 'plugin');
  if (String(__dirname).includes('app.asar') && process.resourcesPath) {
    const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop', 'features', 'computer-use', 'plugin');
    if (fs.existsSync(path.join(unpacked, 'controller.mjs'))) return unpacked;
  }
  return local;
}

function loadModules(pluginDir) {
  const dir = resolvePluginDir(pluginDir);
  return Promise.all([
    import(pathToFileURL(path.join(dir, 'backend.mjs')).href),
    import(pathToFileURL(path.join(dir, 'controller.mjs')).href),
  ]).then(([backend, controller]) => ({
    probeBackend: backend.probeBackend,
    createBackend: backend.createBackend,
    resolveHelper: backend.resolveHelper,
    sanitizeMessage: backend.sanitizeMessage,
    createTurnController: controller.createTurnController,
  }));
}

function createComputerUseHost(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const supported = platform === 'linux';
  const pluginDir = options.pluginDir;
  let modulesPromise;
  const modules = () => {
    if (!modulesPromise) modulesPromise = loadModules(pluginDir);
    return modulesPromise;
  };
  const probeBackend = options.probeBackend || (async args => {
    const mods = await modules();
    return (options.probeBackendImpl || mods.probeBackend)(args);
  });

  let enabled = false;
  let shutdown = false;
  let generation = 0;
  let writerSeq = 0;
  let lastDiagnostics = null;
  let helperVersion = null;
  let lastHostDiagnostic = null;
  let enableIntent = 0;
  let sessionConsentGranted = false;
  const writers = new Set();
  const desktopSessionConsent = {
    isGranted: () => sessionConsentGranted === true,
    grant: () => {
      if (!supported || !enabled || shutdown) return false;
      sessionConsentGranted = true;
      return true;
    },
    revoke: () => { sessionConsentGranted = false; },
  };

  function boundedState(state, actionLabel, diagnostic) {
    const safeState = ALLOWED_STATES.has(state) ? state : 'ready';
    return {
      state: safeState,
      ...(actionLabel ? { actionLabel: safeText(actionLabel, 80) } : {}),
      ...(diagnostic ? { diagnostic: safeText(diagnostic, 240) } : {}),
    };
  }

  function nextGeneration() {
    generation += 1;
    return generation;
  }

  function publishWriterState(writer, state, actionLabel, diagnostic) {
    if (writer.closed || writer.disabled) return null;
    const base = boundedState(state, actionLabel, diagnostic);
    if (writer.failed && state !== 'unavailable' && state !== 'off') {
      base.state = 'unavailable';
      base.diagnostic = safeText(writer.failedDiagnostic || base.diagnostic || 'Computer Use is unavailable for this connection.', 240);
    }
    const event = { ...base, generation: nextGeneration() };
    writer.lastState = event;
    try { writer.publish(event); } catch { /* renderer delivery is best-effort */ }
    return event;
  }

  async function helperStatus() {
    let resolved = null;
    try {
      const mods = await modules();
      resolved = mods.resolveHelper(env);
    } catch {
      resolved = null;
    }
    if (!resolved) return { source: 'installed', path: '', version: helperVersion || null };
    return {
      source: resolved.source || 'installed',
      path: safeText(resolved.path || '', 400),
      version: helperVersion || null,
      ...(resolved.ok ? {} : { error: safeText(resolved.error || '', 400) }),
    };
  }

  function baseStatus() {
    if (!supported) {
      return {
        enabled: false, supported: false, state: 'unavailable', generation,
        diagnostic: 'Linux Computer Use is available only on Linux.',
      };
    }
    if (shutdown) return { enabled: false, supported: true, state: 'unavailable', generation, diagnostic: 'OMP Desktop is shutting down.' };
    return {
      enabled, supported: true, state: enabled ? 'ready' : 'off', generation,
      ...(lastHostDiagnostic ? { diagnostic: safeText(lastHostDiagnostic, 240) } : {}),
    };
  }

  function readinessStatus() {
    if (!lastDiagnostics) return null;
    return {
      readiness: lastDiagnostics.readiness || null,
      limitations: Array.isArray(lastDiagnostics.limitations) ? lastDiagnostics.limitations.slice(0, 12) : [],
    };
  }

  function openWriter({ isCurrent = () => false, confirm = async () => false, publish = () => {} } = {}) {
    const writer = {
      id: ++writerSeq,
      closed: false,
      failed: false,
      failedDiagnostic: '',
      disabled: false,
      attached: false,
      instrumented: false,
      ready: false,
      readySessionId: '',
      child: null,
      controller: null,
      lastState: null,
      pendingCalls: new Set(),
      writeQueue: Promise.resolve(),
      writeQueuedBytes: 0,
      handshakeTimer: null,
      isCurrent: typeof isCurrent === 'function' ? isCurrent : () => false,
      confirm: typeof confirm === 'function' ? confirm : async () => false,
      publish: typeof publish === 'function' ? publish : () => {},
      attach,
      release,
      close,
      stop,
      disable,
      revokeSessionConsent,
      status: () => writerStatus(writer),
    };

    function writerStatus() {
      const base = baseStatus();
      if (!supported || !enabled || writer.disabled || writer.failed) {
        const diagnostic = writer.failed ? (writer.failedDiagnostic || 'Computer Use failed for this connection.') : base.diagnostic;
        return {
          ...base,
          state: !supported ? 'unavailable' : !enabled ? 'off' : writer.failed ? 'unavailable' : base.state,
          ...(diagnostic ? { diagnostic: safeText(diagnostic, 240) } : {}),
          instrumented: writer.instrumented && writer.ready && !writer.failed && !writer.disabled,
        };
      }
      const last = writer.lastState;
      return {
        enabled: true, supported: true,
        state: last && ALLOWED_STATES.has(last.state) ? last.state : 'ready',
        generation: last?.generation ?? generation,
        ...(last?.actionLabel ? { actionLabel: last.actionLabel } : {}),
        ...(last?.diagnostic ? { diagnostic: last.diagnostic } : {}),
        instrumented: writer.instrumented && writer.ready && !writer.failed && !writer.disabled,
      };
    }

    function clearHandshakeTimer() {
      if (writer.handshakeTimer) { clearTimeout(writer.handshakeTimer); writer.handshakeTimer = null; }
    }

    function ensureController() {
      if (writer.controller) return Promise.resolve(writer.controller);
      return modules().then(mods => {
        if (writer.closed) throw new Error('The computer-use writer is closed.');
        if (writer.controller) return writer.controller;
        const createBackendForTurn = arg => options.createBackendImpl ? options.createBackendImpl(arg) : mods.createBackend(arg);
        const probeForTurn = arg => options.probeBackendImpl ? options.probeBackendImpl(arg) : mods.probeBackend(arg);
        const controller = mods.createTurnController({
          env,
          createBackend: createBackendForTurn,
          probeBackend: probeForTurn,
          combinedConsent: true,
          sessionConsent: desktopSessionConsent,
          confirm: async (dialog, meta = {}) => {
            if (writer.closed || writer.failed || writer.disabled) return false;
            const sessionId = meta.turn?.sessionId || '';
            if (!writer.isCurrent(sessionId)) return false;
            if (typeof writer.confirm !== 'function') return false;
            let answer = false;
            try { answer = Boolean(await writer.confirm(dialog, { sessionId })); }
            catch { answer = false; }
            if (writer.closed || writer.failed || writer.disabled) return false;
            if (!writer.isCurrent(sessionId)) return false;
            return answer;
          },
          status: event => {
            if (writer.closed || writer.disabled) return;
            if (writer.failed) {
              if (event.state === 'stopped' || event.state === 'ready' || event.state === 'off') return;
            }
            publishWriterState(writer, event.state, event.actionLabel, event.diagnostic);
          },
          guard: info => Boolean(!writer.closed && !writer.failed && !writer.disabled && writer.ready &&
            writer.instrumented && writer.isCurrent(info?.sessionId || '')),
        });
        writer.controller = controller;
        return controller;
      }).catch(error => {
        failWriter('The computer-use controller could not be loaded.');
        throw error;
      });
    }

    function writeFrame(frame) {
      const child = writer.child;
      const stream = child?.stdio?.[5];
      if (!stream || typeof stream.write !== 'function' || writer.closed) {
        return Promise.reject(new Error('The computer-use pipe is unavailable.'));
      }
      const payload = Buffer.from(JSON.stringify(frame) + '\n', 'utf8');
      if (payload.length > MAX_REPLY_BYTES) return Promise.reject(new Error('The computer-use reply exceeds 8 MiB.'));
      if (writer.writeQueuedBytes + payload.length > MAX_REPLY_BYTES * 2) {
        failWriter('The computer-use host reply queue overflowed.');
        return Promise.reject(new Error('The computer-use reply queue overflowed.'));
      }
      writer.writeQueuedBytes += payload.length;
      const write = writer.writeQueue.then(() => new Promise((resolve, reject) => {
        if (writer.closed) return reject(new Error('The computer-use pipe is closed.'));
        const done = () => {
          writer.writeQueuedBytes = Math.max(0, writer.writeQueuedBytes - payload.length);
          resolve();
        };
        let accepted;
        try { accepted = stream.write(payload, () => done()); }
        catch (error) { writer.writeQueuedBytes = Math.max(0, writer.writeQueuedBytes - payload.length); reject(error); return; }
        if (accepted === false) stream.once('drain', () => {});
      }));
      writer.writeQueue = write.catch(() => {});
      return write;
    }

    function reply(id, result) {
      if (writer.closed) return Promise.resolve();
      let safeResult = result;
      if (!plain(safeResult) || !Array.isArray(safeResult.content)) safeResult = textError('The computer-use result was invalid.');
      const frame = { type: 'result', id, result: safeResult };
      try {
        if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > MAX_REPLY_BYTES) {
          return writeFrame({ type: 'refusal', id, message: 'The computer-use result exceeds the 8 MiB reply limit.' }).catch(() => {});
        }
      } catch {
        return Promise.resolve();
      }
      return writeFrame(frame).catch(() => {
        if (!writer.closed) failWriter('The computer-use host could not reply to the extension.');
      });
    }

    function refusePending(message) {
      for (const id of [...writer.pendingCalls]) {
        writer.pendingCalls.delete(id);
        void reply(id, textRefusal(message));
      }
    }

    function failWriter(diagnostic) {
      if (writer.failed || writer.closed) return;
      const message = safeText(diagnostic, 240) || 'Computer Use failed for this connection. Start a new connection.';
      writer.failed = true;
      writer.failedDiagnostic = message;
      writer.instrumented = false;
      writer.ready = false;
      clearHandshakeTimer();
      refusePending(message);
      if (writer.controller) {
        void writer.controller.close().catch(() => {});
        writer.controller = null;
      }
      const failedState = { state: 'unavailable', diagnostic: message, generation: nextGeneration() };
      writer.lastState = failedState;
      if (!writer.disabled && !writer.closed) {
        try { writer.publish(failedState); } catch { /* best-effort */ }
      }
    }

    function handleFrameText(text) {
      if (!text.trim() || writer.closed) return;
      if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BYTES) {
        failWriter('The computer-use extension sent an oversized request.');
        return;
      }
      let frame;
      try { frame = JSON.parse(text); }
      catch { failWriter('The computer-use extension sent malformed JSON.'); return; }
      if (!plain(frame) || typeof frame.type !== 'string' || !ALLOWED_INBOUND.has(frame.type)) {
        failWriter('The computer-use extension sent an unsupported frame.');
        return;
      }
      if (writer.failed || writer.disabled) {
        if (frame.type === 'call' && typeof frame.id === 'string' && frame.id.length > 0 && frame.id.length <= 256) {
          void reply(frame.id, textRefusal(writer.failed ? (writer.failedDiagnostic || 'Computer Use is unavailable for this connection.') : 'Computer Use is disabled. Enable it in Settings and start a new connection.'));
        }
        return;
      }
      if (!writer.ready && frame.type !== 'ready') {
        failWriter('The computer-use extension did not complete its handshake.');
        return;
      }
      if (frame.type === 'ready') {
        if (writer.ready) return;
        if (frame.version !== 1 || typeof frame.sessionId !== 'string' || frame.sessionId.length > 128 ||
            (frame.mode !== undefined && typeof frame.mode !== 'string' || (typeof frame.mode === 'string' && frame.mode.length > 32))) {
          failWriter('The computer-use extension sent an invalid handshake.');
          return;
        }
        writer.ready = true;
        writer.readySessionId = frame.sessionId;
        clearHandshakeTimer();
        publishWriterState(writer, 'ready');
        void ensureController().catch(() => {});
        return;
      }
      if (frame.type === 'begin') {
        if (!Number.isSafeInteger(frame.epoch) || frame.epoch < 0 || frame.epoch > 1_000_000_000 ||
            typeof frame.sessionId !== 'string' || frame.sessionId.length > 128 ||
            (frame.mode !== undefined && typeof frame.mode !== 'string')) {
          failWriter('The computer-use extension sent an invalid turn start frame.');
          return;
        }
        if (writer.readySessionId && frame.sessionId && frame.sessionId !== writer.readySessionId) {
          failWriter('The computer-use session identity changed. Start a new connection.');
          return;
        }
        void ensureController().then(controller => {
          if (writer.closed || writer.failed || writer.disabled) return;
          controller.beginTurn({
            epoch: frame.epoch, sessionId: frame.sessionId, mode: frame.mode || '',
            agentKind: 'main', context: { agentKind: 'main', mode: frame.mode || 'rpc' },
          });
        }).catch(() => {});
        return;
      }
      if (frame.type === 'call') {
        if (typeof frame.id !== 'string' || frame.id.length < 1 || frame.id.length > 256 ||
            !Number.isSafeInteger(frame.epoch) || frame.epoch < 0 || frame.epoch > 1_000_000_000 ||
            typeof frame.sessionId !== 'string' || frame.sessionId.length > 128 ||
            typeof frame.action !== 'string' || frame.action.length > 64 || !plain(frame.params)) {
          failWriter('The computer-use extension sent an invalid tool call frame.');
          return;
        }
        if (writer.readySessionId && frame.sessionId && frame.sessionId !== writer.readySessionId) {
          failWriter('The computer-use session identity changed. Start a new connection.');
          return;
        }
        if (writer.pendingCalls.has(frame.id)) {
          failWriter('The computer-use extension reused a pending call id.');
          return;
        }
        writer.pendingCalls.add(frame.id);
        const callId = frame.id;
        void ensureController().then(controller => {
          if (writer.closed || writer.failed || writer.disabled) {
            return textRefusal('Computer Use is not available for this connection.');
          }
          return controller.execute({
            callId,
            epoch: frame.epoch,
            sessionId: frame.sessionId,
            action: frame.action,
            params: frame.params,
            context: { agentKind: 'main', mode: frame.mode || 'rpc' },
          });
        }).catch(error => textError(safeText(error?.message || 'Computer use failed.', 400)))
          .then(result => {
            // refusePending/close already removed the id and sent the only terminal frame.
            if (!writer.pendingCalls.delete(callId)) return;
            return reply(callId, result);
          });
        return;
      }
      if (frame.type === 'cancel') {
        if (typeof frame.id !== 'string' || frame.id.length > 256 || !Number.isSafeInteger(frame.epoch)) {
          failWriter('The computer-use extension sent an invalid cancel frame.');
          return;
        }
        void ensureController().then(controller => controller.cancel({ id: frame.id, epoch: frame.epoch })).catch(() => {});
        return;
      }
      if (frame.type === 'end') {
        if (!Number.isSafeInteger(frame.epoch) || (frame.sessionId !== undefined && typeof frame.sessionId !== 'string')) return;
        void ensureController().then(controller => controller.endTurn({ epoch: frame.epoch, reason: typeof frame.reason === 'string' ? frame.reason.slice(0, 32) : 'end' })).catch(() => {});
      }
    }

    function attach(child) {
      if (shutdown || !supported || platform !== 'linux') return;
      if (writer.closed || writer.attached || writer.failed || writer.disabled) return;
      if (!enabled) return;
      const out = child?.stdio?.[5];
      const input = child?.stdio?.[6];
      if (!out || typeof out.write !== 'function' || !input || typeof input.on !== 'function') {
        writer.failed = true;
        writer.failedDiagnostic = 'The OMP Desktop writer did not provide the dedicated computer-use pipes. Start a new connection.';
        writer.instrumented = false;
        writer.lastState = { state: 'unavailable', diagnostic: writer.failedDiagnostic, generation: nextGeneration() };
        try { writer.publish(writer.lastState); } catch { /* ignore */ }
        return;
      }
      writer.attached = true;
      writer.instrumented = true;
      writer.child = child;
      let buffer = '';
      const onData = chunk => {
        if (writer.closed) return;
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (Buffer.byteLength(buffer, 'utf8') > MAX_REQUEST_BYTES && !buffer.includes('\n')) {
          buffer = '';
          failWriter('The computer-use extension sent an oversized request.');
          return;
        }
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (Buffer.byteLength(line, 'utf8') > MAX_REQUEST_BYTES) {
            failWriter('The computer-use extension sent an oversized request.');
            break;
          }
          handleFrameText(line);
          if (writer.failed) { buffer = ''; break; }
        }
      };
      input.setEncoding?.('utf8');
      input.on('data', onData);
      input.on('error', () => failWriter('The computer-use pipe failed. Start a new connection.'));
      input.on('end', () => { if (!writer.closed && !writer.failed) failWriter('The computer-use extension closed its pipe. Start a new connection.'); });
      out.on('error', () => failWriter('The computer-use pipe failed. Start a new connection.'));
      child.once('exit', () => { if (!writer.closed) void close(); });
      writer.handshakeTimer = setTimeout(() => {
        if (!writer.ready && !writer.closed) failWriter('The computer-use extension did not complete its handshake. Start a new connection.');
      }, HANDSHAKE_TIMEOUT_MS);
      writer.handshakeTimer.unref?.();
    }

    function revokeSessionConsent(diagnostic = 'Computer Use session permission was revoked.') {
      const controller = writer.controller;
      if (!controller || typeof controller.revokeConsent !== 'function') return;
      try { controller.revokeConsent(diagnostic); } catch { /* ignore */ }
    }

    async function release() {
      if (writer.closed || writer.failed || writer.disabled) return;
      const controller = writer.controller;
      if (controller) {
        try { await controller.release('released'); } catch { /* ignore */ }
      } else {
        publishWriterState(writer, 'stopped', null, 'Computer Use was released for this turn.');
      }
    }

    async function stop(expectedGeneration) {
      if (writer.closed || writer.disabled || writer.failed) return { status: 'unavailable' };
      const active = writer.lastState;
      if (!active || active.generation !== expectedGeneration ||
          !['observing', 'controlling'].includes(active.state)) {
        return { status: 'stale', ...writerStatus() };
      }
      const controller = writer.controller;
      if (!controller) return { status: 'stale', ...writerStatus() };
      try { await controller.stop('Computer Use was stopped for this turn.'); }
      catch { return { status: 'error', message: 'Computer Use could not be stopped.' }; }
      return { status: 'stopped', ...writerStatus() };
    }

    async function disable() {
      if (writer.closed || writer.disabled) return;
      sessionConsentGranted = false;
      writer.disabled = true;
      writer.instrumented = false;
      writer.ready = false;
      clearHandshakeTimer();
      refusePending('Computer Use was disabled. Enable it in Settings and start a new connection.');
      const controller = writer.controller;
      writer.controller = null;
      if (controller) {
        try { await controller.stop('Computer Use was disabled.'); } catch { /* ignore */ }
        try { await controller.close(); } catch { /* ignore */ }
      }
      writer.lastState = null;
      try { writer.publish({ state: 'off', diagnostic: 'Computer Use is disabled.', generation: nextGeneration() }); } catch { /* ignore */ }
    }

    async function close() {
      if (writer.closed) return;
      writer.closed = true;
      writer.instrumented = false;
      writer.ready = false;
      clearHandshakeTimer();
      writers.delete(writer);
      refusePending('The OMP Desktop computer-use writer closed.');
      const controller = writer.controller;
      writer.controller = null;
      if (controller) {
        try { await controller.close(); } catch { /* ignore */ }
      }
      try { writer.child?.stdio?.[5]?.end?.(); } catch { /* ignore */ }
      try { writer.child?.stdio?.[6]?.destroy?.(); } catch { /* ignore */ }
      writer.child = null;
      writer.attached = false;
    }

    writers.add(writer);
    if (writers.size > MAX_WRITERS) {
      const oldest = writers.values().next().value;
      if (oldest && oldest !== writer) void oldest.close();
    }
    return writer;
  }

  async function status(writer = null) {
    const base = baseStatus();
    const helper = await helperStatus();
    const cached = readinessStatus();
    const writerState = writer ? writer.status() : null;
    const merged = writerState ? { ...base, ...writerState, generation: writerState.generation || base.generation } : base;
    return {
      ...merged,
      helper,
      ...(cached ? { readiness: cached.readiness, limitations: cached.limitations } : {}),
      instrumented: writerState ? writerState.instrumented === true : false,
    };
  }

  async function check() {
    if (!supported) return { status: 'unavailable', diagnostic: 'Linux Computer Use is available only on Linux.', readiness: null, limitations: [] };
    if (shutdown) return { status: 'unavailable', diagnostic: 'OMP Desktop is shutting down.', readiness: null, limitations: [] };
    let result;
    try { result = await probeBackend({ env }); }
    catch (error) {
      const mods = await modules().catch(() => null);
      result = { status: 'unavailable', diagnostic: safeText(mods?.sanitizeMessage?.(error?.message) || error?.message || 'Computer Use check failed.', 240), readiness: null, limitations: [] };
    }
    if (result?.status === 'busy' && lastDiagnostics) {
      return { ...lastDiagnostics, busy: true, diagnostic: 'Another Linux Computer Use session is active; showing the last diagnostics.' };
    }
    if (result?.status === 'ready') {
      lastDiagnostics = result;
      helperVersion = result.server?.version || helperVersion;
      lastHostDiagnostic = null;
    } else if (result?.status === 'busy') {
      lastHostDiagnostic = 'Computer Use is currently in use.';
    } else {
      lastHostDiagnostic = safeText(result?.diagnostic || 'Computer Use helper is unavailable.', 240);
    }
    const helper = { ...(await helperStatus()), ...(result?.helper || {}) };
    if (!helper.version && result?.server?.version) helper.version = result.server.version;
    return {
      ...result,
      helper: { ...helper, version: helper.version || null },
      ...(result?.readiness ? { readiness: result.readiness } : {}),
      limitations: Array.isArray(result?.limitations) ? result.limitations.slice(0, 12) : [],
      ...(result?.diagnostic ? { diagnostic: safeText(result.diagnostic, 240) } : {}),
    };
  }

  async function setEnabled(next) {
    if (typeof next !== 'boolean') return { status: 'unavailable', enabled, message: 'Invalid Computer Use setting.' };
    if (!supported) return { status: 'unavailable', enabled: false, message: 'Linux Computer Use is available only on Linux.' };
    if (shutdown) return { status: 'unavailable', enabled: false, message: 'OMP Desktop is shutting down.' };
    const intent = ++enableIntent;
    if (next === enabled) return { status: enabled ? 'ready' : 'off', ...(await status()) };
    if (!next) {
      enabled = false;
      sessionConsentGranted = false;
      nextGeneration();
      const active = [...writers];
      for (const writer of active) await writer.disable();
      lastHostDiagnostic = null;
      return { status: 'off', ...(await status()) };
    }
    let checked;
    try { checked = await probeBackend({ env }); }
    catch (error) {
      const mods = await modules().catch(() => null);
      checked = { status: 'unavailable', diagnostic: safeText(mods?.sanitizeMessage?.(error?.message) || error?.message || 'The Linux Computer Use helper could not be verified.', 240) };
    }
    // A newer enable/disable request wins over a late probe result.
    if (intent !== enableIntent || shutdown) return { status: enabled ? 'ready' : 'off', ...(await status()) };
    if (checked?.status !== 'ready') {
      const diagnostic = safeText(checked?.diagnostic || 'The Linux Computer Use helper could not be verified.', 240);
      lastHostDiagnostic = diagnostic;
      return {
        status: 'unavailable', enabled: false, diagnostic,
        ...(checked?.readiness ? { readiness: checked.readiness } : {}),
        limitations: Array.isArray(checked?.limitations) ? checked.limitations.slice(0, 12) : [],
        helper: checked?.helper || await helperStatus(),
      };
    }
    enabled = true;
    lastDiagnostics = checked;
    helperVersion = checked.server?.version || helperVersion;
    lastHostDiagnostic = null;
    nextGeneration();
    return { status: 'ready', ...(await status()) };
  }

  async function stop(expectedGeneration) {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) return { status: 'unavailable', message: 'Invalid Computer Use generation.' };
    if (!supported || !enabled) return { status: 'unavailable', ...(await status()) };
    let matched = null;
    for (const writer of writers) {
      if (writer.lastState?.generation === expectedGeneration) { matched = writer; break; }
    }
    const result = matched ? await matched.stop(expectedGeneration) : { status: 'stale', ...(await status()) };
    sessionConsentGranted = false;
    for (const writer of writers) {
      if (writer === matched) continue;
      try { writer.revokeSessionConsent('Computer Use was stopped for this session.'); } catch { /* ignore */ }
    }
    return result;
  }

  async function releaseAll() {
    sessionConsentGranted = false;
    for (const writer of [...writers]) {
      try { await writer.release(); } catch { /* ignore */ }
    }
  }

  async function shutdownHost() {
    if (shutdown) return;
    shutdown = true;
    enableIntent += 1;
    enabled = false;
    sessionConsentGranted = false;
    nextGeneration();
    const active = [...writers];
    await Promise.allSettled(active.map(writer => writer.close()));
    writers.clear();
  }

  function restorePersistedEnabled(value) {
    if (!supported || shutdown) return false;
    if (value !== true) return false;
    sessionConsentGranted = false;
    if (!enabled) {
      enabled = true;
      lastHostDiagnostic = null;
      nextGeneration();
    }
    return true;
  }

  return {
    get enabled() { return enabled; },
    get supported() { return supported; },
    openWriter,
    status,
    check,
    setEnabled,
    restorePersistedEnabled,
    stop,
    releaseAll,
    shutdown: shutdownHost,
  };
}

module.exports = {
  createComputerUseHost,
  MAX_REQUEST_BYTES,
  MAX_REPLY_BYTES,
  HANDSHAKE_TIMEOUT_MS,
  safeText,
};
