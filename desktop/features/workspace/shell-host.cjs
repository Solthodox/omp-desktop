const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { userInfo } = require('node:os');
const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');
const { createPtyTransport } = require('../chat/interactive/pty-transport.cjs');
const { createTerminalSurface } = require('../chat/interactive/terminal-surface.cjs');

const { toSurfaceBounds } = require('./surface-bounds.cjs');

const noWorkspace = 'This chat’s terminal workspace is unavailable.';
const unsupported = 'Workspace terminals are available on Linux only.';
const unavailable = (message = noWorkspace) => ({ status: 'unavailable', state: 'unavailable', message });
const unsafeKernel = 'Workspace terminals need Linux pidfds and Python pidfd support to close shell jobs safely.';
const tools = new Set(['new', 'git', 'changes', 'files', 'subagents', 'terminal', 'browser', 'side-chat', 'audit', 'autoresearch', 'llama']);
const isLive = shell => shell?.state === 'starting' || shell?.state === 'running';
const MAX_ASSISTANT_BUFFER = 64 * 1024;

// Stateful stream stripper for ANSI/VT escape sequences (including sequences split across chunks)
// and disallowed control characters, keeping printable text plus \n and \t.
function createAnsiStripper() {
  let mode = 'text'; // 'text' | 'esc' | 'csi' | 'osc' | 'osc_esc' | 'str' | 'str_esc'
  return function strip(chunk) {
    let out = '';
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      if (mode === 'text') {
        if (code === 0x1b) { mode = 'esc'; continue; }
        if (code === 0x9b) { mode = 'csi'; continue; }
        if (code === 0x9d) { mode = 'osc'; continue; }
        if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) { mode = 'str'; continue; }
        if (code === 0x0d) continue; // normalize CRLF -> LF
        if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code >= 0xa0))) {
          out += chunk[i];
        }
      } else if (mode === 'esc') {
        if (code === 0x5b) { mode = 'csi'; continue; } // '['
        if (code === 0x5d) { mode = 'osc'; continue; } // ']'
        if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) { mode = 'str'; continue; } // P, X, ^, _
        if (code >= 0x20 && code <= 0x2f) continue; // intermediate bytes
        mode = 'text';
      } else if (mode === 'csi') {
        if (code >= 0x40 && code <= 0x7e) mode = 'text';
      } else if (mode === 'osc') {
        if (code === 0x07 || code === 0x9c) mode = 'text';
        else if (code === 0x1b) mode = 'osc_esc';
      } else if (mode === 'osc_esc') {
        if (code === 0x5c) mode = 'text'; // '\\'
        else if (code === 0x1b) mode = 'osc_esc';
        else mode = 'osc';
      } else if (mode === 'str') {
        if (code === 0x9c) mode = 'text';
        else if (code === 0x1b) mode = 'str_esc';
      } else if (mode === 'str_esc') {
        if (code === 0x5c) mode = 'text';
        else if (code === 0x1b) mode = 'str_esc';
        else mode = 'str';
      }
    }
    return out;
  };
}
const descriptorId = ({ kind, key }) => (kind === 'child' || kind === 'vibe-worker') ? `${kind}:${key}` : kind;

function normalizeTabs(tabs, active) {
  if (!Array.isArray(tabs) || !tabs.length || tabs.length > 32) return;
  const seen = new Set(), normalized = [];
  for (const tab of tabs) {
    if (!tab || typeof tab !== 'object') return;
    const keys = Object.keys(tab), { kind } = tab;
    if (kind === 'child' || kind === 'vibe-worker') {
      if (keys.length !== 3 || typeof tab.key !== 'string' || !tab.key.length || tab.key.length > 192 ||
          typeof tab.label !== 'string' || !tab.label.length || tab.label.length > 512) return;
      normalized.push({ kind, key: tab.key, label: tab.label });
    } else {
      if (keys.length !== 1 || !tools.has(kind)) return;
      normalized.push({ kind });
    }
    const id = descriptorId(tab);
    if (seen.has(id)) return;
    seen.add(id);
  }
  if (seen.has(active)) return normalized;
}

const effective = profile => profile && [profile.mode, profile.name ?? null];
const journalMatch = ({ executable, profile, id, path: journal, cwd }) => JSON.stringify([executable, effective(profile), id, journal, cwd]);
const savedWorkspaceKey = row => JSON.stringify(['saved', journalMatch(row), row.identity]);
const projectWorkspaceKey = ({ executable, profile, cwd }) => JSON.stringify(['project', executable, effective(profile), cwd]);

async function executableFile(file) {
  if (!file || !path.isAbsolute(file)) return false;
  try {
    if (!(await fs.stat(file)).isFile()) return false;
    await fs.access(file, constants.X_OK);
    return true;
  } catch { return false; }
}

async function shellLaunch(cwd, { assistant = false } = {}) {
  const user = userInfo();
  let executable;
  for (const file of [process.env.SHELL, user.shell, '/bin/sh']) {
    if (await executableFile(file)) { executable = file; break; }
  }
  if (!executable) throw new Error('No executable local shell was found. Check SHELL or your account shell.');
  if (!await executableFile('/usr/bin/python3')) throw new Error('Workspace terminals require /usr/bin/python3.');
  const env = {
    HOME: process.env.HOME || user.homedir,
    USER: user.username,
    LOGNAME: user.username,
    SHELL: executable,
    TERM: assistant ? 'dumb' : 'xterm-256color',
    ...(assistant ? {} : { COLORTERM: 'truecolor' }),
  };
  const allowPattern = assistant
    ? /^(?:PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|XDG_(?:(?:CONFIG|CACHE|DATA|STATE)_HOME|(?:CONFIG|DATA)_DIRS))$/
    : /^(?:PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|DESKTOP_SESSION|XDG_(?:RUNTIME_DIR|CURRENT_DESKTOP|SESSION_TYPE|SESSION_DESKTOP|SESSION_ID|(?:CONFIG|CACHE|DATA|STATE)_HOME|(?:CONFIG|DATA)_DIRS)|SSH_AUTH_SOCK)$/;
  for (const [key, value] of Object.entries(process.env)) {
    if (allowPattern.test(key)) env[key] = value;
  }
  return { executable, cwd, env };
}

function createWorkspaceShellHost({ window, drain, createSurface = createTerminalSurface, createTransport = createPtyTransport }) {
  const entries = new Map(), bindings = new Map(), liveShells = new Set();
  let visible, shutdown = false;
  const status = shell => shell && ({ instance: shell.instance, state: shell.state, message: shell.message });
  function notify(binding, event) {
    if (binding?.current() && !binding.document.isDestroyed()) binding.document.send('omp:workspace-terminal', { lease: binding.lease, ...event });
  }
  function update(entry) {
    for (const binding of bindings.values()) if (binding.entry === entry && !binding.closeOnly)
      notify(binding, { type: 'state', terminalState: status(entry.shell) });
  }
  function hide(binding) {
    if (!visible || binding && visible.binding !== binding) return;
    const { shell } = visible;
    visible = undefined;
    shell.surface?.hide();
  }
  function invalidate(document) {
    const binding = bindings.get(document);
    if (!binding) return;
    hide(binding);
    bindings.delete(document);
  }
  function disposeShell(shell) {
    if (shell.disposed) return shell.closing;
    if (visible?.shell === shell) hide();
    shell.disposed = true;
    shell.surface?.dispose();
    shell.closing = (async () => {
      const initialTransport = shell.transport;
      await Promise.allSettled([shell.starting, initialTransport?.close()]);
      if (shell.transport && shell.transport !== initialTransport) {
        await shell.transport.close().catch(() => {});
      }
      liveShells.delete(shell);
    })();
    drain(shell.closing);
    return shell.closing;
  }
  function disposeAssistantShell(shell) {
    if (!shell || shell.disposed) return shell?.closing;
    shell.disposed = true;
    shell.closing = (async () => {
      const initialTransport = shell.transport;
      await Promise.allSettled([shell.starting, initialTransport?.close()]);
      if (shell.transport && shell.transport !== initialTransport) {
        await shell.transport.close().catch(() => {});
      }
      liveShells.delete(shell);
    })();
    drain(shell.closing);
    return shell.closing;
  }
  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    for (const [document, binding] of bindings) if (binding.entry === entry) invalidate(document);
    const work = [];
    if (entry.shell) work.push(disposeShell(entry.shell));
    if (entry.assistantShell) work.push(disposeAssistantShell(entry.assistantShell));
    return work.length ? Promise.allSettled(work) : undefined;
  }
  function touch(key, entry) {
    entries.delete(key);
    entries.set(key, entry);
    const attached = new Set([...bindings.values()].map(binding => binding.entry));
    let idle = 0;
    for (const value of entries.values()) if (!attached.has(value) && !isLive(value.shell) && !isLive(value.assistantShell)) ++idle;
    if (idle <= 32) return;
    for (const [oldKey, value] of entries) {
      if (attached.has(value) || isLive(value.shell) || isLive(value.assistantShell)) continue;
      drop(oldKey);
      if (--idle <= 32) break;
    }
  }
  function migrate(before, after) {
    if (before === after || entries.has(after)) return;
    const entry = entries.get(before);
    if (!entry) return;
    entries.delete(before);
    entry.key = after;
    touch(after, entry);
  }
  function bind(document, resolved, fence, verify, canShow, initial) {
    invalidate(document);
    if (shutdown || !fence() || !resolved) return unavailable(process.platform === 'linux' ? noWorkspace : unsupported);
    const { key, cwd, closeOnly = false } = resolved;
    let entry = entries.get(key);
    if (!entry && closeOnly) return unavailable();
    entry ??= {
      key,
      workspaceKey: randomUUID(),
      tabs: initial?.tabs ?? [{ kind: 'new' }],
      active: initial?.active ?? 'new',
    };
    const binding = { document, entry, cwd, lease: randomUUID(), closeOnly, current: fence, verify, canShow };
    bindings.set(document, binding);
    touch(key, entry);
    const terminalState = closeOnly ? { ...unavailable(), instance: entry.shell?.instance } :
      process.platform !== 'linux' ? unavailable(unsupported) : status(entry.shell);
    return { status: 'ready', workspaceKey: entry.workspaceKey, lease: binding.lease,
      tabs: entry.tabs, active: entry.active, terminalState };
  }
  function bound(document, lease) {
    const binding = bindings.get(document);
    if (!shutdown && binding && binding.lease === lease && binding.current()) return binding;
  }
  function save(document, lease, tabs, active) {
    const binding = bound(document, lease);
    if (!binding) return false;
    const normalized = normalizeTabs(tabs, active);
    if (!normalized) return false;
    binding.entry.tabs = normalized;
    binding.entry.active = active;
    if (active !== 'terminal') hide(binding);
    return true;
  }
  const isShown = (entry, shell) => visible?.shell === shell && visible.binding.entry === entry &&
    entry.active === 'terminal' && !visible.binding.closeOnly &&
    visible.binding.current() && visible.binding.canShow() && !shell.confirmingClose && !shell.disposed;

  async function start(binding, entry, shell) {
    const current = () => !shell.disposed && !shutdown && bindings.get(binding.document) === binding && binding.current();
    const verified = async () => current() && await binding.verify() === entry.key && current();
    try {
      if (!await verified()) throw new Error(noWorkspace);
      const options = await shellLaunch(binding.cwd);
      if (!current()) throw new Error(noWorkspace);
      const initialSize = Promise.withResolvers();
      shell.surface = createSurface({ window, label: 'Workspace shell', scrollback: 5000,
        onInput: data => { if (shell.state === 'running' && isShown(entry, shell)) shell.transport.write(data); },
        onResize: (cols, rows) => {
          if (!isShown(entry, shell)) return;
          if (shell.size?.cols === cols && shell.size.rows === rows) return;
          shell.size = { cols, rows };
          shell.transport?.resize(cols, rows);
          initialSize.resolve();
        },
        onEscape: () => {
          if (!isShown(entry, shell)) return;
          visible.binding.document.focus();
          notify(visible.binding, { type: 'escape' });
        },
        onCrash: () => {
          if (shell.disposed) return;
          disposeShell(shell);
          shell.state = 'failed';
          shell.message = 'The terminal view closed. Restart the shell to continue.';
          update(entry);
        },
      });
      await shell.surface.ready;
      for (const attached of bindings.values()) if (attached.entry === entry) notify(attached, { type: 'layout' });
      if (entry.active === 'terminal' && binding.canShow())
        await Promise.race([initialSize.promise, delay(150, undefined, { ref: false })]);
      if (!current()) throw new Error(noWorkspace);
      const transport = await createTransport({ ...options, ...shell.size, mode: 'shell' });
      if (shell.disposed) {
        await transport.close().catch(() => {});
        return;
      }
      shell.transport = transport;
      const startup = await transport.started;
      if (!startup.started) {
        await transport.close().catch(() => {});
        throw new Error(startup.error === 'PTY_PIDFD_UNAVAILABLE' ? unsafeKernel : 'Could not execute the workspace shell.');
      }
      if (!await verified()) { await transport.close(); throw new Error(noWorkspace); }
      const stdout = transport.stdout;
      let pending, offset = 0;
      const flush = () => {
        while (pending && !shell.disposed) {
          const part = pending.subarray(offset, offset + 24 * 1024);
          if (!shell.surface.write(part)) return;
          offset += part.length;
          if (offset === pending.length) { pending = undefined; offset = 0; stdout.resume(); }
        }
      };
      shell.surface.onDrain(flush);
      stdout.on('data', data => {
        if (shell.disposed) return;
        stdout.pause();
        pending = data;
        flush();
      });
      // Broker diagnostics are never shell output or renderer status.
      transport.stderr.resume();
      shell.state = 'running';
      shell.message = 'Shell running';
      update(entry);
      for (const attached of bindings.values()) if (attached.entry === entry) notify(attached, { type: 'layout' });
      void transport.exited.then(async ({ code, signal, error }) => {
        liveShells.delete(shell);
        if (shell.disposed) return;
        await shell.surface.whenDrained();
        if (shell.disposed) return;
        const failed = Boolean(error);
        shell.state = failed ? 'failed' : 'exited';
        shell.message = failed ? 'Could not start the workspace shell.' :
          signal ? `Shell exited (${signal}).` : `Shell exited with status ${code}.`;
        update(entry);
      });
    } catch (error) {
      if (shell.disposed) {
        await shell.transport?.close?.().catch(() => {});
        return;
      }
      disposeShell(shell);
      shell.state = 'failed';
      shell.message = [noWorkspace, unsafeKernel, 'No executable local shell was found. Check SHELL or your account shell.',
        'Workspace terminals require /usr/bin/python3.'].includes(error.message) ? error.message : 'Could not start the workspace shell.';
      update(entry);
    }
  }
  async function open(document, lease) {
    const binding = bound(document, lease);
    if (!binding || binding.closeOnly || !binding.canShow() || binding.entry.active !== 'terminal') return unavailable();
    if (process.platform !== 'linux') return unavailable(unsupported);
    const { entry } = binding;
    const existing = entry.shell;
    if (existing?.state === 'running') {
      if (await binding.verify() !== entry.key) {
        if (bound(document, lease) !== binding) return unavailable();
        hide(binding);
        binding.closeOnly = true;
        return { ...unavailable(), instance: existing.instance };
      }
      return bound(document, lease) === binding && entry.shell === existing ? status(existing) : unavailable();
    }
    if (existing?.state === 'starting') return status(existing);
    if (liveShells.size >= 8)
      return { instance: existing?.instance, state: 'failed', message: 'Close another terminal before opening a new one' };
    if (entry.shell) {
      await disposeShell(entry.shell);
      if (bound(document, lease) !== binding || binding.entry !== entry) return unavailable();
    }
    const shell = entry.shell = { instance: randomUUID(), state: 'starting', message: 'Starting shell…' };
    liveShells.add(shell);
    shell.starting = start(binding, entry, shell);
    return status(shell);
  }
  function layout(document, lease, instance, bounds) {
    const binding = bound(document, lease), shell = binding?.entry.shell;
    if (!shell || shell.instance !== instance) return unavailable();
    if (bounds === null) { hide(binding); return { status: 'hidden' }; }
    if (binding.closeOnly || !binding.canShow() || binding.entry.active !== 'terminal' || shell.disposed || shell.confirmingClose)
      return unavailable();
    const surfaceBounds = toSurfaceBounds(binding.document, bounds, window.contentView.getBounds());
    if (!surfaceBounds) { hide(binding); return unavailable(); }
    if (visible?.binding !== binding || visible.shell !== shell) hide();
    if (!shell.surface?.show(surfaceBounds, { focus: bounds.focus === true && shell.state === 'running' })) {
      hide(binding);
      return unavailable();
    }
    visible = { binding, shell };
    return { status: 'shown' };
  }
  async function close(document, lease, instance, confirm) {
    const binding = bound(document, lease), shell = binding?.entry.shell;
    if (!shell || shell.instance !== instance || shell.confirmingClose || shell.disposed) return unavailable();
    hide(binding);
    shell.confirmingClose = true;
    try {
      if (isLive(shell) && !await confirm()) return { status: 'canceled' };
      if (bound(document, lease) !== binding || binding.entry.shell !== shell) return unavailable();
      binding.entry.shell = undefined;
      await disposeShell(shell);
      return { status: 'closed' };
    } finally {
      shell.confirmingClose = false;
      if (binding.entry.shell === shell) notify(binding, { type: 'layout' });
    }
  }
  async function openAssistantShell(workspaceKey, cwd, verify) {
    if (shutdown || !workspaceKey || !cwd) return unavailable();
    if (process.platform !== 'linux') return unavailable(unsupported);
    let entry = entries.get(workspaceKey);
    if (!entry) {
      entry = { key: workspaceKey, workspaceKey: randomUUID(), tabs: [{ kind: 'new' }], active: 'new' };
      entries.set(workspaceKey, entry);
      touch(workspaceKey, entry);
    }
    const existing = entry.assistantShell;
    if (existing && !existing.disposed && (existing.state === 'running' || existing.state === 'starting')) {
      if (existing.state === 'starting') await existing.starting.catch(() => {});
      if (!existing.disposed && existing.state === 'running') {
        if (typeof verify === 'function' && await verify() !== entry.key) {
          await disposeAssistantShell(existing);
          if (entry.assistantShell === existing) entry.assistantShell = undefined;
          return unavailable();
        }
        return { status: 'ready', terminalId: existing.instance, state: existing.state, message: existing.message };
      }
    }
    if (liveShells.size >= 8) {
      return { status: 'limit', state: 'failed', message: 'Close another terminal before opening a new one.' };
    }
    if (existing) {
      await disposeAssistantShell(existing);
      if (entry.assistantShell === existing) entry.assistantShell = undefined;
    }
    const shell = {
      instance: randomUUID(),
      state: 'starting',
      message: 'Starting assistant shell…',
      buffer: '',
      startOffset: 0,
      endOffset: 0,
      truncated: false,
      exitCode: null,
      exitSignal: null,
      disposed: false,
      transport: null,
      starting: null,
    };
    entry.assistantShell = shell;
    liveShells.add(shell);

    const decoder = new StringDecoder('utf8');
    const stripAnsi = createAnsiStripper();
    const appendOutput = text => {
      if (!text) return;
      shell.buffer += text;
      shell.endOffset += text.length;
      if (shell.buffer.length > MAX_ASSISTANT_BUFFER) {
        const dropCount = shell.buffer.length - MAX_ASSISTANT_BUFFER;
        shell.buffer = shell.buffer.slice(dropCount);
        shell.startOffset += dropCount;
        shell.truncated = true;
      }
    };

    shell.starting = (async () => {
      try {
        if (typeof verify === 'function' && await verify() !== entry.key) throw new Error(noWorkspace);
        const options = await shellLaunch(cwd, { assistant: true });
        if (shell.disposed || shutdown) throw new Error(noWorkspace);
        const transport = await createTransport({ ...options, cols: 120, rows: 32, mode: 'shell' });
        if (shell.disposed || shutdown) {
          await transport.close().catch(() => {});
          return;
        }
        shell.transport = transport;
        const startup = await transport.started;
        if (!startup.started) {
          await transport.close().catch(() => {});
          throw new Error(startup.error === 'PTY_PIDFD_UNAVAILABLE' ? unsafeKernel : 'Could not execute the workspace shell.');
        }
        if (typeof verify === 'function' && await verify() !== entry.key) {
          await transport.close().catch(() => {});
          throw new Error(noWorkspace);
        }
        transport.stdout.on('data', chunk => {
          if (shell.disposed) return;
          appendOutput(stripAnsi(decoder.write(chunk)));
        });
        transport.stderr.resume();
        shell.state = 'running';
        shell.message = 'Shell running';
        void transport.exited.then(({ code, signal, error }) => {
          liveShells.delete(shell);
          if (shell.disposed) return;
          const tail = decoder.end();
          if (tail) appendOutput(stripAnsi(tail));
          const failed = Boolean(error);
          shell.state = failed ? 'failed' : 'exited';
          shell.exitCode = code ?? null;
          shell.exitSignal = signal ?? null;
          shell.message = failed ? 'Could not start the workspace shell.' :
            signal ? `Shell exited (${signal}).` : `Shell exited with status ${code}.`;
        });
      } catch (error) {
        liveShells.delete(shell);
        if (!shell.disposed) {
          await shell.transport?.close?.().catch(() => {});
          shell.state = 'failed';
          shell.message = [noWorkspace, unsafeKernel, 'No executable local shell was found. Check SHELL or your account shell.',
            'Workspace terminals require /usr/bin/python3.'].includes(error.message)
            ? error.message
            : 'Could not start the workspace shell.';
        }
      }
    })();

    await shell.starting;
    if (shell.disposed || shell.state !== 'running') {
      return { status: 'unavailable', state: shell.state, message: shell.message };
    }
    return { status: 'ready', terminalId: shell.instance, state: shell.state, message: shell.message };
  }

  function getAssistantShell(workspaceKey, terminalId) {
    const entry = entries.get(workspaceKey);
    const shell = entry?.assistantShell;
    if (!shell || shell.disposed || (terminalId && shell.instance !== terminalId)) return null;
    return { entry, shell };
  }

  function writeAssistantShell(workspaceKey, terminalId, text) {
    const found = getAssistantShell(workspaceKey, terminalId);
    if (!found) return { status: 'stale', message: 'Terminal instance is no longer available.' };
    const { shell } = found;
    if (shell.state !== 'running' || !shell.transport) {
      return { status: 'unavailable', state: shell.state, message: shell.message || 'Shell is not running.' };
    }
    try {
      const ok = shell.transport.write(text);
      if (ok === false) return { status: 'unavailable', message: 'Terminal input backpressure; wait and retry.' };
      return { status: 'accepted', terminalId: shell.instance };
    } catch {
      return { status: 'unavailable', message: 'Could not write to the assistant terminal.' };
    }
  }

  function readAssistantShell(workspaceKey, terminalId, cursor = 0) {
    const found = getAssistantShell(workspaceKey, terminalId);
    if (!found) return { status: 'stale', message: 'Terminal instance is no longer available.' };
    const { shell } = found;
    const requested = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const truncated = requested < shell.startOffset || (requested === 0 && shell.truncated);
    const effectiveStart = Math.max(requested, shell.startOffset);
    const sliceFrom = Math.max(0, effectiveStart - shell.startOffset);
    const output = sliceFrom < shell.buffer.length ? shell.buffer.slice(sliceFrom) : '';
    return {
      status: 'ready',
      terminalId: shell.instance,
      state: shell.state,
      output,
      cursor: shell.endOffset,
      truncated,
      ...(shell.state !== 'running' ? { exitCode: shell.exitCode, exitSignal: shell.exitSignal, message: shell.message } : {}),
    };
  }

  function interruptAssistantShell(workspaceKey, terminalId) {
    const found = getAssistantShell(workspaceKey, terminalId);
    if (!found) return { status: 'stale', message: 'Terminal instance is no longer available.' };
    const { shell } = found;
    if (shell.state !== 'running' || !shell.transport) {
      return { status: 'unavailable', state: shell.state, message: shell.message || 'Shell is not running.' };
    }
    try {
      shell.transport.write('\x03');
      return { status: 'accepted', terminalId: shell.instance };
    } catch {
      return { status: 'unavailable', message: 'Could not interrupt the assistant terminal.' };
    }
  }

  async function closeAssistantShell(workspaceKey, terminalId) {
    const found = getAssistantShell(workspaceKey, terminalId);
    if (!found) return { status: 'stale', message: 'Terminal instance is no longer available.' };
    const { entry, shell } = found;
    entry.assistantShell = undefined;
    await disposeAssistantShell(shell);
    return { status: 'closed', terminalId: shell.instance };
  }

  function getAssistantShellSnapshot(workspaceKey) {
    const found = getAssistantShell(workspaceKey, '');
    if (!found) return { open: false };
    const { shell } = found;
    return {
      open: true,
      terminalId: shell.instance,
      state: shell.state,
      output: shell.buffer,
      cursor: shell.endOffset,
      truncated: shell.truncated,
      exitCode: shell.exitCode,
      exitSignal: shell.exitSignal,
      message: shell.message,
    };
  }

  async function dropAllAssistantShells() {
    const work = [];
    for (const entry of entries.values()) {
      if (entry.assistantShell) {
        const shell = entry.assistantShell;
        entry.assistantShell = undefined;
        work.push(disposeAssistantShell(shell));
      }
    }
    await Promise.allSettled(work);
  }

  return {
    bind, invalidate, migrate, drop, save, open, layout, close,
    openAssistantShell,
    writeAssistantShell,
    readAssistantShell,
    interruptAssistantShell,
    closeAssistantShell,
    getAssistantShellSnapshot,
    dropAllAssistantShells,
    suspend(document) { const binding = bindings.get(document); if (binding) hide(binding); },
    relayout(document) {
      const binding = bindings.get(document);
      if (!binding) return;
      hide(binding);
      notify(binding, { type: 'layout' });
    },
    shutdown() {
      shutdown = true;
      for (const key of entries.keys()) drop(key);
    },
  };
}

module.exports = { createWorkspaceShellHost, journalMatch, savedWorkspaceKey, projectWorkspaceKey, createAnsiStripper, shellLaunch };
