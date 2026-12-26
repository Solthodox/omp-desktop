const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const { userInfo } = require('node:os');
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

async function shellLaunch(cwd) {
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
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
  };
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(?:PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS|DESKTOP_SESSION|XDG_(?:RUNTIME_DIR|CURRENT_DESKTOP|SESSION_TYPE|SESSION_DESKTOP|SESSION_ID|(?:CONFIG|CACHE|DATA|STATE)_HOME|(?:CONFIG|DATA)_DIRS)|SSH_AUTH_SOCK)$/.test(key)) env[key] = value;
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
  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    for (const [document, binding] of bindings) if (binding.entry === entry) invalidate(document);
    if (entry.shell) return disposeShell(entry.shell);
  }
  function touch(key, entry) {
    entries.delete(key);
    entries.set(key, entry);
    const attached = new Set([...bindings.values()].map(binding => binding.entry));
    let idle = 0;
    for (const value of entries.values()) if (!attached.has(value) && !isLive(value.shell)) ++idle;
    if (idle <= 32) return;
    for (const [oldKey, value] of entries) {
      if (attached.has(value) || isLive(value.shell)) continue;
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
  return {
    bind, invalidate, migrate, drop, save, open, layout, close,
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

module.exports = { createWorkspaceShellHost, journalMatch, savedWorkspaceKey, projectWorkspaceKey };
