'use strict';

// Test-only private display, D-Bus, AT-SPI and GTK fixture for Linux Computer Use.
// Never targets the live display, host session bus, real profile or input devices.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const run = promisify(execFile);

const GTK_APP = String.raw`
import gi, json, os, sys
gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk
GLib.set_application_name("OMP synthetic fixture")
if not Gtk.init_check(None)[0]:
    raise RuntimeError("private X11 display unavailable")
LOG = os.environ["OMP_CU_FIXTURE_LOG"]

def record(event, widget, value):
    row = json.dumps({"event": event, "widget": widget, "value": value}, ensure_ascii=True)
    with open(LOG, "a", encoding="ascii") as stream:
        stream.write(row + "\n")
    print(row, flush=True)

def on_draw(widget, cr, color):
    width, height = widget.get_allocated_width(), widget.get_allocated_height()
    cr.set_source_rgb(*color)
    cr.rectangle(0, 0, width, height)
    cr.fill()
    return False

windows = []
specs = [("Alpha", (0.10, 0.80, 0.35)), ("Beta", (0.80, 0.25, 1.0))]
for index, (name, color) in enumerate(specs):
    window = Gtk.Window(title="OMP Fixture " + name)
    window.set_default_size(360, 200)
    window.move(40 + index * 460, 60)
    window.connect("destroy", lambda *_: Gtk.main_quit())
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
    box.set_border_width(12)
    entry = Gtk.Entry()
    button = Gtk.Button(label="Apply " + name)
    entry.get_accessible().set_name(name + " entry")
    button.get_accessible().set_name(name + " button")
    entry.connect("changed", lambda widget, n=name: record("changed", n + " entry", widget.get_text()))
    button.connect("clicked", lambda widget, n=name: record("clicked", n + " button", True))
    marker = Gtk.DrawingArea()
    marker.set_size_request(96, 48)
    marker.get_accessible().set_name("marker-" + name)
    marker.connect("draw", on_draw, color)
    box.pack_start(entry, False, False, 0)
    box.pack_start(button, False, False, 0)
    box.pack_start(marker, False, False, 0)
    window.add(box)
    window.show_all()
    windows.append(window)
record("ready", "fixture", True)
Gtk.main()
`;

const CHECK_READY = String.raw`
import gi, sys, time
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi
targets = {n + s for n in ("Alpha", "Beta") for s in (" entry", " button")}
def visit(node, found, budget, depth=0):
    if not node or depth > 8 or budget[0] <= 0:
        return
    budget[0] -= 1
    try:
        name = node.get_name()
    except Exception:
        name = None
    if name in targets:
        found[name] = node
    try:
        count = min(32, node.get_child_count())
    except Exception:
        count = 0
    for index in range(count):
        try:
            visit(node.get_child_at_index(index), found, budget, depth + 1)
        except Exception:
            pass
end = time.monotonic() + 10
while time.monotonic() < end:
    found = {}
    try:
        visit(Atspi.get_desktop(0), found, [320])
    except Exception:
        pass
    if set(found) == targets:
        print("ready", flush=True)
        sys.exit(0)
    time.sleep(0.1)
sys.stderr.write("fixture accessibility tree missing expected controls\n")
sys.exit(1)
`;

const A11Y_ADDRESS = String.raw`
import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
address = bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress", None,
    GLib.VariantType.new("(s)"), Gio.DBusCallFlags.NONE, 6000, None).unpack()[0]
print(address, flush=True)
`;

function requireExecutable(name, paths = []) {
  for (const candidate of [name, ...paths]) {
    const resolved = candidate.startsWith('/') ? candidate : null;
    if (resolved) {
      try { fs.accessSync(resolved, fs.constants.X_OK); return resolved; } catch { /* continue */ }
      continue;
    }
    try {
      const found = execFileSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
      if (found) return found;
    } catch { /* continue */ }
  }
  throw new Error(`Computer-use fixture dependency missing: ${name}. Install it or use a disposable VM; no host fallback is attempted.`);
}

function makeXauthority(file) {
  const field = bytes => { const len = Buffer.alloc(2); len.writeUInt16BE(bytes.length); return Buffer.concat([len, bytes]); };
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([255, 255]),
    field(Buffer.alloc(0)), field(Buffer.alloc(0)),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')), field(randomBytes(16)),
  ]), { mode: 0o600 });
}

function waitForFile(file, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() >= deadline) return reject(new Error(`fixture did not create ${path.basename(file)}`));
      setTimeout(tick, 30);
    };
    tick();
  });
}

function resolveWindowManagerOption(wm, helperTools) {
 if (wm !== 'auto') return { wm, helperTools: helperTools.slice() };
 const configured = process.env.OMP_COMPUTER_USE_TEST_WM;
 const configuredTools = (process.env.OMP_COMPUTER_USE_TEST_HELPER_TOOLS || '').split(path.delimiter).filter(Boolean);
 if (configured) return { wm: configured, helperTools: helperTools.concat(configuredTools) };
 const candidates = [
 { wm: '/tmp/omp-openbox/run-openbox.sh', tools: ['/tmp/omp-openbox/root/usr/bin'] },
 { wm: '/usr/bin/openbox', tools: [] },
 ];
 for (const candidate of candidates) {
 if (!fs.existsSync(candidate.wm)) continue;
 const tools = helperTools.concat(candidate.tools);
 const wmctrl = tools.map(dir => path.join(dir, 'wmctrl')).find(file => fs.existsSync(file)) || (fs.existsSync('/usr/bin/wmctrl') ? '/usr/bin/wmctrl' : null);
 if (wmctrl) return { wm: candidate.wm, helperTools: tools };
 }
 throw new Error('Computer-use fixture requires an EWMH window manager (Openbox) and wmctrl. Install them or extract them into /tmp/omp-openbox; the fixture never installs packages.');
}

async function createComputerUseFixture({ wm = null, screen = '1024x640x24', helperTools = [] } = {}) {
 ({ wm, helperTools } = resolveWindowManagerOption(wm, helperTools));
  const xvfb = requireExecutable('Xvfb');
  const xdotool = requireExecutable('xdotool');
  const dbus = requireExecutable('dbus-daemon');
  const python = requireExecutable('/usr/bin/python3');
  const gsettings = requireExecutable('gsettings');
  const bwrap = requireExecutable('/usr/bin/bwrap');
  const registryd = requireExecutable('/usr/libexec/at-spi2-registryd');
  try {
    execFileSync(python, ['-c', 'import gi; gi.require_version("Gtk","3.0"); gi.require_version("Atspi","2.0"); from gi.repository import Gtk, Atspi'], { stdio: 'ignore' });
  } catch { throw new Error('Computer-use fixture dependency missing: python3 GI with GTK 3 and AT-SPI 2 typelibs.'); }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-fixture-'));
  fs.chmodSync(root, 0o700);
  const home = path.join(root, 'home'), runDir = path.join(root, 'run'), tmp = path.join(root, 'tmp');
  const xdgConfig = path.join(root, 'xdg-config'), xdgData = path.join(root, 'xdg-data');
  const xdgCache = path.join(root, 'xdg-cache'), xdgState = path.join(root, 'xdg-state');
  const helperRuntime = path.join(root, 'helper-runtime');
  for (const dir of [home, runDir, tmp, xdgConfig, xdgData, xdgCache, xdgState, helperRuntime]) fs.mkdirSync(dir, { mode: 0o700 });
  const xauthority = path.join(root, 'xauthority');
  makeXauthority(xauthority);
  const changesFile = path.join(root, 'changes.ndjson');
  fs.writeFileSync(changesFile, '', { mode: 0o600 });
  const gtkScript = path.join(root, 'gtk-app.py');
  fs.writeFileSync(gtkScript, GTK_APP, { mode: 0o600 });

  const baseEnv = {
    PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_RUNTIME_DIR: runDir, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache, XDG_STATE_HOME: xdgState,
    GSETTINGS_BACKEND: 'dconf', NO_AT_BRIDGE: '0', GDK_BACKEND: 'x11',
  };
  const jobs = [];
  let closed = false;
  function spawnJob(command, args, env, { detached = false } = {}) {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached });
    const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
    jobs.unshift(async () => {
      try { if (child.exitCode === null) child.kill('SIGTERM'); } catch { /* ignore */ }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 500);
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 1200))]);
      clearTimeout(timer);
      try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* ignore */ }
    });
    return child;
  }
  async function firstLine(child, label) {
    return new Promise((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => reject(new Error(`${label} did not start`)), 10000);
      child.stderr.on('data', () => {});
      child.stdout.on('data', data => {
        buffer += data;
        if (!buffer.includes('\n')) return;
        clearTimeout(timer);
        resolve(buffer.split('\n')[0].trim());
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`${label} exited during startup (${code})`)); });
    });
  }

  let env, displayNumber, displaySocket, a11yAddress, gtkApp, wmProcess;
  try {
    const xChild = spawnJob(xvfb, ['-displayfd', '1', '-auth', xauthority, '-nolisten', 'tcp', '-screen', '0', screen], baseEnv);
    const number = await firstLine(xChild, 'Xvfb');
    if (!/^\d+$/.test(number)) throw new Error('Xvfb returned an invalid display number');
    displayNumber = Number(number);
    displaySocket = `/tmp/.X11-unix/X${displayNumber}`;
    await waitForFile(displaySocket, 4000);
    env = { ...baseEnv, DISPLAY: `:${displayNumber}`, XAUTHORITY: xauthority };

    const busPath = path.join(runDir, 'bus');
    const busChild = spawnJob(dbus, ['--session', '--nofork', '--nopidfile', `--address=unix:path=${busPath}`, '--print-address=1'], env);
    const busAddress = await firstLine(busChild, 'dbus-daemon');
    if (!busAddress.includes(busPath)) throw new Error('private session bus did not bind the fixture path');
    env = { ...env, DBUS_SESSION_BUS_ADDRESS: busAddress };

    try {
      await run(gsettings, ['set', 'org.gnome.desktop.interface', 'toolkit-accessibility', 'true'], { env, cwd: root, timeout: 8000 });
      const { stdout } = await run(gsettings, ['get', 'org.gnome.desktop.interface', 'toolkit-accessibility'], { env, cwd: root, timeout: 8000 });
      if (stdout.trim() !== 'true') throw new Error('private dconf toolkit-accessibility did not persist');
    } catch (error) {
      throw new Error(`Computer-use fixture could not configure private accessibility: ${error.message}`);
    }

    const a11y = await run(python, ['-I', '-c', A11Y_ADDRESS], { env, cwd: root, timeout: 12000 });
    a11yAddress = a11y.stdout.trim().split('\n').pop();
    if (!a11yAddress) throw new Error('private AT-SPI bus address was not reported');
    const match = /^unix:path=([^,]+)/.exec(a11yAddress);
    if (!match || !match[1].startsWith(root + path.sep)) {
      throw new Error('private AT-SPI bus must use a socket inside the fixture directory for sandboxing');
    }
    env = { ...env, AT_SPI_BUS_ADDRESS: a11yAddress };
    const registry = spawnJob(registryd, ['--use-gnome-session'], env);
    registry.stderr.on('data', data => { if (process.env.OMP_CU_DEBUG) process.stderr.write('[registry] ' + data); });
    await new Promise(resolve => setTimeout(resolve, 250));

    gtkApp = spawnJob(python, ['-I', gtkScript], { ...env, OMP_CU_FIXTURE_LOG: changesFile });
    gtkApp.stderr.on('data', data => { if (process.env.OMP_CU_DEBUG) process.stderr.write('[gtk-app] ' + data); });
    if (process.env.OMP_CU_DEBUG) gtkApp.stdout.on('data', data => process.stderr.write('[gtk-out] ' + data));
    await waitForFile(changesFile, 4000);
    await run(python, ['-I', '-c', CHECK_READY], { env, cwd: root, timeout: 15000 });

    if (wm) {
      wmProcess = spawnJob(wm, [], env);
      wmProcess.stderr.on('data', data => { if (process.env.OMP_CU_DEBUG) process.stderr.write('[wm] ' + data); });
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } catch (error) {
    await close();
    throw error;
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const stop of jobs) { try { await stop(); } catch { /* ignore */ } }
    try { execFileSync('pkill', ['-f', root], { stdio: 'ignore' }); } catch { /* ignore */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  function changes() {
    if (!fs.existsSync(changesFile)) return [];
    return fs.readFileSync(changesFile, 'utf8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  }
  async function waitForChange(predicate, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = predicate(changes());
      if (value) return value;
      if (Date.now() >= deadline) throw new Error('fixture change was not observed');
      await new Promise(resolve => setTimeout(resolve, 60));
    }
  }
  function clearChanges() { fs.writeFileSync(changesFile, ''); }

  function sandboxHelper(sourceHelper) {
    if (typeof sourceHelper !== 'string' || !path.isAbsolute(sourceHelper)) throw new Error('sandboxHelper requires an absolute helper path');
    const source = fs.realpathSync(sourceHelper);
    if (!fs.lstatSync(source).isFile()) throw new Error('sandboxHelper requires a helper file');
    fs.accessSync(source, fs.constants.X_OK);
    // Copy the helper into the private fixture root with 0700 permissions so a
    // standalone build artifact with a permissive umask cannot widen the sandbox.
    const realHelper = path.join(root, 'helper-bin');
    fs.copyFileSync(source, realHelper);
    fs.chmodSync(realHelper, 0o700);
    const wrapper = path.join(root, `sandboxed-helper-${randomBytes(4).toString('hex')}`);
    const systemDirs = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc/fonts', '/etc/ld.so.cache', '/etc/alternatives', '/etc/gtk-3.0', '/etc/xdg']
      .filter(dir => fs.existsSync(dir));
    const args = [
      '--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net',
      '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home', '--tmpfs', '/run',
      '--dir', '/tmp/.X11-unix',
    ];
    for (const dir of systemDirs) args.push('--ro-bind', dir, dir);
    args.push('--bind', root, root);
    args.push('--bind', displaySocket, displaySocket);
    args.push('--ro-bind', realHelper, '/fixture/helper');
    const toolBinds = [];
    helperTools.forEach((dir, index) => {
      if (typeof dir !== 'string' || !path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) {
        throw new Error('helperTools entries must be absolute directories');
      }
      const target = `/fixture-tools-${index}`;
      args.push('--ro-bind', dir, target);
      toolBinds.push(target);
    });
    const envPairs = {
      PATH: [...toolBinds, '/usr/bin', '/bin'].join(':'), HOME: helperRuntime, LANG: 'C.UTF-8', TMPDIR: helperRuntime,
      DISPLAY: `:${displayNumber}`, XAUTHORITY: xauthority, GDK_BACKEND: 'x11',
      DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS, AT_SPI_BUS_ADDRESS: a11yAddress,
      XDG_RUNTIME_DIR: helperRuntime,
      XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData, XDG_CACHE_HOME: xdgCache, XDG_STATE_HOME: xdgState,
      GSETTINGS_BACKEND: 'dconf', NO_AT_BRIDGE: '0',
    };
    for (const [key, value] of Object.entries(envPairs)) args.push('--setenv', key, value);
    args.push('--chdir', '/');
    const script = `#!/bin/sh\nexec ${JSON.stringify(bwrap)} ${args.map(arg => JSON.stringify(arg)).join(' ')} -- /fixture/helper "$@"\n`;
    fs.writeFileSync(wrapper, script, { mode: 0o700 });
    return wrapper;
  }

  async function button(pid, title, label, press = true) {
    const deadline = Date.now() + 12000;
    let id;
    const pattern = `^${String(title).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
    while (!id) {
      try {
        const { stdout } = await run(xdotool, ['search', '--onlyvisible', '--all', '--pid', String(pid), '--name', pattern], { env, timeout: 1200 });
        id = stdout.trim();
      } catch {
        if (Date.now() >= deadline) throw new Error(`Expected native fixture dialog ${title}`);
        await new Promise(resolve => setTimeout(resolve, 80));
      }
    }
    if (!/^\d+$/.test(id)) throw new Error('Expected exactly one native fixture dialog');
    if (!press) return;
    const keys = label === 'Cancel' || label === 'Deny' ? ['Escape'] : ['Tab', 'Return'];
    await run(xdotool, ['windowfocus', '--sync', id, 'key', ...keys], { env, timeout: 5000 });
  }

  async function screenshotOfDisplay(file) {
    await run('import', ['-display', env.DISPLAY, '-window', 'root', file], { env, timeout: 10000 });
  }

  return {
    root, env, displayNumber, displaySocket, a11yAddress, changesFile,
    helperRuntime, xauthority,
    changes, waitForChange, clearChanges,
    sandboxHelper, button, screenshotOfDisplay,
    close,
  };
}

module.exports = { createComputerUseFixture };
