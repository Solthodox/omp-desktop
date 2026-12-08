const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { promisify } = require('node:util');
const run = promisify(execFile);

// Input is confined to a private X server and an exact window of our Electron process.
async function privateDisplay(root, fixtureEnv) {
  const XAUTHORITY = path.join(root, 'xauthority');
  // FamilyWild, with an empty display number: Xvfb chooses the number after
  // reading its -auth file. The cookie file is accessible only to its owner.
  function field(bytes) {
    const len = Buffer.alloc(2); len.writeUInt16BE(bytes.length);
    return Buffer.concat([len, bytes]);
  }
  fs.writeFileSync(XAUTHORITY, Buffer.concat([Buffer.from([255, 255]), field(Buffer.alloc(0)), field(Buffer.alloc(0)),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')), field(randomBytes(16))]), { mode: 0o600 });
  const env = { ...fixtureEnv, PATH: process.env.PATH, XAUTHORITY,
    ...(process.env.LD_LIBRARY_PATH && { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH }),
    GIO_USE_VFS: 'local', GIO_USE_VOLUME_MONITOR: 'unix', GSETTINGS_BACKEND: 'memory' };
  const jobs = [];
  async function launch(command, args) {
    // Portal-activated processes can inherit the bus daemon's pipes. Never
    // keep the test runner open while waiting for an unrelated helper's EOF.
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
    jobs.unshift(async () => { child.kill(); child.stdout.destroy(); await exited; });
    return new Promise((resolve, reject) => {
      let line = '';
      const timer = setTimeout(() => reject(new Error(`${command} did not start`)), 10000);
      child.once('error', err => { clearTimeout(timer); reject(err); });
      child.once('close', code => { clearTimeout(timer); reject(new Error(`${command} stopped: ${code}`)); });
      child.stdout.on('data', data => {
        line += data; if (!line.includes('\n')) return;
        clearTimeout(timer); resolve(line.split('\n')[0]);
      });
    });
  }
  async function close() { for (const stop of jobs) await stop(); }
  try {
    const number = await launch('Xvfb', ['-displayfd', '1', '-auth', XAUTHORITY, '-nolisten', 'tcp', '-screen', '0', '1280x900x24']);
    if (!/^\d+$/.test(number)) throw new Error('Xvfb returned an invalid display number');
    env.DISPLAY = `:${number}`;
    env.DBUS_SESSION_BUS_ADDRESS = await launch('dbus-daemon', ['--session', '--nofork', '--nopidfile', '--print-address=1']);
    const button = async (pid, title, label, press = true) => {
      const deadline = Date.now() + 15000;
      let id;
      while (!id) {
        try {
          const { stdout } = await run('xdotool', ['search', '--onlyvisible', '--all', '--pid', String(pid),
            '--name', `^${title}$`], { env, timeout: 1000 });
          id = stdout.trim();
        } catch {
          if (Date.now() >= deadline) throw new Error(`Expected the fixture's native ${title} dialog.`);
          await new Promise(resolve => setTimeout(resolve, 75));
        }
      }
      if (!/^\d+$/.test(id)) throw new Error('Expected exactly one native fixture dialog.');
      if (!press) return;
      // Both dialogs have exactly two buttons, default/cancel first. Exercise
      // actual GTK keyboard navigation rather than synthesizing a returned index.
      await run('xdotool', ['windowfocus', '--sync', id, 'key', ...(label === 'Cancel' || label === 'Deny' ?
        ['Escape'] : ['Tab', 'Return'])], { env, timeout: 5000 });
    };
    return { DISPLAY: env.DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS, button, close };
  } catch (error) { await close(); throw error; }
}

module.exports = { privateDisplay };
