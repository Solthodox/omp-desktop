const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { test } = require('node:test');
const { connect, fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;
const closeTerminal = '#workspace-tablist button[aria-label="Close Terminal"]';
const read = file => fs.readFile(file, 'utf8').then(value => value.trim(), () => '');
const gone = pid => until(async () => !(await fs.stat(`/proc/${pid}`).catch(() => null)));

async function key(cdp, fields) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...fields });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
}
async function termEval(cdp, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.text);
  return result.value;
}
async function line(cdp, text) {
  await termEval(cdp, 'document.querySelector(".xterm-helper-textarea")?.focus()');
  await cdp.send('Input.insertText', { text });
  await key(cdp, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
}
async function setup(t) {
  const fixture = await createResumeFixture(omp);
  await fs.appendFile(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('shared shell directory');
  const picker = fixture.project('launch directory is not the chat cwd');
  const display = await privateDisplay(fixture.root, fixture.env);
  let ui;
  const attached = [];
  t.after(async () => {
    for (const connection of attached) connection.close();
    try { await ui?.close(); }
    finally { try { await display.close(); } finally { await fixture.close(); } }
  });
  async function launch() {
    ui = await fixtureWindow({ ...fixture.env, PATH: `${path.dirname(omp)}:${fixture.env.PATH}`, OMP_PROFILE: 'qa', SHELL: '/bin/bash',
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: picker });
    const evaluate = ui.evaluate;
    const visible = selector => evaluate(`Boolean(${node(selector)}?.checkVisibility())`);
    const click = async selector => {
      await until(() => evaluate(`Boolean(${node(selector)}?.checkVisibility() && !${node(selector)}.disabled)`));
      await evaluate(`${node(selector)}.click()`);
    };
    const targets = async () => (await (await fetch(`http://127.0.0.1:${ui.debugPort}/json/list`)).json())
      .filter(target => target.type === 'page' && target.url.split('?')[0].endsWith('/terminal.html'));
    async function attachedShell(except = []) {
      const target = await until(async () => (await targets()).find(entry => !except.includes(entry.id)));
      const cdp = await connect(target.webSocketDebuggerUrl);
      attached.push(cdp);
      await until(() => termEval(cdp, 'Boolean(document.querySelector(".xterm-helper-textarea") && document.querySelector(".xterm-rows"))'));
      return { id: target.id, cdp };
    }
    async function openTool(kind) {
      await until(() => evaluate(`!${node('#workspace-new-tab')}.disabled`));
      if (await visible(`#tab-${kind}`)) return click(`#tab-${kind}`);
      if (!await visible('[data-workspace-tool]')) await click('#workspace-new-tab');
      await click(`[data-workspace-tool=${q(kind)}]`);
    }
    async function preview(chat) {
      const group = `#sessions button[data-session-group=${q(chat.cwd)}]`;
      if (!await visible(`#sessions button[data-session-id=${q(chat.id)}]`)) await click(group);
      await click(`#sessions button[data-session-id=${q(chat.id)}]`);
      await until(() => evaluate(`${node('#connection-status')}.textContent.includes('Viewing saved conversation') &&
        ${node(`#sessions button[data-session-id=${q(chat.id)}]`)}.ariaCurrent === 'true' && !${node('#workspace-new-tab')}.disabled`));
    }
    async function status(text) {
      await until(() => evaluate(`${node('#workspace-terminal-status')}.textContent.includes(${q(text)})`));
    }
    async function confirm(label) {
      await click(closeTerminal);
      await display.button(ui.pid, 'Close terminal', label);
    }
    async function clickNativeTerminal() {
      await until(() => evaluate(`${node('#workspace-terminal-slot')}.checkVisibility() && !${node('#workspace-new-tab')}.disabled`));
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      nativeArgs('windowfocus', '--sync', 'WINDOW');
      const { x, y } = await evaluate(`(() => {
        const rect = ${node('#workspace-terminal-slot')}.getBoundingClientRect();
        return { x: Math.round((rect.left + rect.width / 2) * devicePixelRatio),
          y: Math.round((rect.top + rect.height / 2) * devicePixelRatio) };
      })()`);
      nativeArgs('mousemove', '--window', 'WINDOW', x, y, 'click', '1');
    }
    // Send real display input only to this fixture's private X server and exact window.
    const env = { ...fixture.env, PATH: process.env.PATH, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY };
    function nativeArgs(...args) {
      const id = execFileSync('xdotool', ['search', '--onlyvisible', '--all', '--pid', String(ui.pid),
        '--name', '^OMP desktop$'], { env, encoding: 'utf8' }).trim();
      assert.match(id, /^\d+$/);
      execFileSync('xdotool', args.map(a => a === 'WINDOW' ? id : String(a)), { env, timeout: 5000 });
    }
    await until(() => evaluate(`${node('#prompt-text')} && !${node('#prompt-text')}.disabled && !${node('#workspace-new-tab')}.disabled`));
    return { ...ui, visible, click, preview, openTool, attachedShell, targets, status, confirm,
      nativeArgs, native: (title, label) => display.button(ui.pid, title, label), clickNativeTerminal };
  }
  return { fixture, launch, cwd, picker };
}

test('workspace terminal stays inside the slot across page zoom, rail resize and reopen', options, async t => {
  const { fixture: f, launch } = await setup(t);
  const ui = await launch();
  await ui.openTool('terminal'); await ui.status('Shell running');
  const shell = await ui.attachedShell();
  const before = path.join(f.root, 'before zoom'), after = path.join(f.root, 'after zoom');
  await line(shell.cdp, `held=zoom; echo "$$" > ${q(before)}`);
  const pid = await until(() => read(before));
  const initialRatio = await ui.evaluate('devicePixelRatio');
  const slot = () => ui.evaluate(`(() => {
    const r = ${node('#workspace-terminal-slot')}.getBoundingClientRect(), scale = devicePixelRatio;
    return { left: r.left * scale, top: r.top * scale, width: r.width * scale, height: r.height * scale };
  })()`);
  const size = () => termEval(shell.cdp, '[innerWidth * devicePixelRatio, innerHeight * devicePixelRatio]');
  async function aligned() {
    // Check actual native hit-testing on both sides of the seam, not just CSS geometry.
    let r, actual;
    try {
      await until(async () => {
        r = await slot(); actual = await size();
        return Math.abs(actual[0] - r.width) <= 4 && Math.abs(actual[1] - r.height) <= 4;
      }, 3000);
    } catch { assert.fail(`native terminal ${actual} vs slot ${JSON.stringify(r)}`); }
    const xMid = r.left + r.width / 2, yMid = r.top + r.height / 2;
    for (const [x, y, foreground] of [[r.left - 5, yMid, false], [r.left + 5, yMid, true],
      [xMid, r.top - 5, false], [xMid, r.top + 5, true]]) {
      const received = foreground ? code => termEval(shell.cdp, code) : ui.evaluate;
      await received('globalThis.__zoomProbe = false; document.addEventListener("mousemove", () => { globalThis.__zoomProbe = true; }, { once:true, capture:true })');
      ui.nativeArgs('mousemove', '--window', 'WINDOW', Math.round(x), Math.round(y));
      await until(() => received('globalThis.__zoomProbe'));
    }
  }
  async function zoom(accelerator, changed) {
    // Focus the workspace, not xterm: xterm deliberately consumes its own shortcuts.
    ui.nativeArgs('windowfocus', '--sync', 'WINDOW', 'mousemove', '--window', 'WINDOW', 50, 20, 'click', '1');
    await ui.evaluate(`${node('#prompt-text')}.focus()`);
    ui.nativeArgs('key', '--clearmodifiers', accelerator);
    await until(async () => changed(await ui.evaluate('devicePixelRatio')));
    await ui.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  }
  await aligned();
  await zoom('ctrl+minus', v => v < initialRatio * .99); await aligned();
  const previousWidth = (await slot()).width;
  await ui.evaluate(`${node('#resize-workspace')}.focus()`);
  await key(ui.cdp, { key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await until(async () => (await slot()).width > previousWidth); await aligned();
  await ui.openTool('files');
  await zoom('ctrl+0', v => Math.abs(v - initialRatio) < .01);
  await zoom('ctrl+plus', v => v > initialRatio * 1.01);
  const blocked = path.join(f.root, 'hidden zoom input');
  await line(shell.cdp, `echo hidden > ${q(blocked)}`);
  await ui.openTool('terminal'); await ui.status('Shell running');
  await aligned();
  await line(shell.cdp, `printf '%s:%s' "$$" "$held" > ${q(after)}`);
  assert.equal(await until(() => read(after)), `${pid}:zoom`);
  assert.equal(await read(blocked), '');
  assert.deepEqual((await ui.targets()).map(v => v.id), [shell.id]);
});

test('saved preview keeps its real shell, output and jobs across rail and same-cwd chat switches', options, async t => {
  const { fixture: f, launch, cwd } = await setup(t);
  const a = await f.seedChat(cwd, { text: 'First saved terminal chat', title: 'First terminal' });
  const b = await f.seedChat(cwd, { text: 'Other saved terminal chat', title: 'Other terminal' });
  const journalA = await fs.readFile(a.file), journalB = await fs.readFile(b.file);
  const leaseA = await f.lease(cwd, a.id), leaseB = await f.lease(cwd, b.id);
  const providerCalls = f.server.completionCalls;
  const ui = await launch();
  assert.equal((await ui.targets()).length, 0);
  assert.equal(await ui.visible('#workspace-terminal-slot'), false);
  await ui.preview(a);
  await ui.openTool('terminal');
  await ui.status('Shell running');
  const first = await ui.attachedShell();
  const initial = path.join(f.root, 'initial'), resized = path.join(f.root, 'resized'), output = path.join(f.root, 'output');
  const job = path.join(f.root, 'foreground job'), delayed = path.join(f.root, 'background result');
  await line(first.cdp, `owned=first; { pwd -P; test -t 0 && echo tty; echo "$$"; stty size; } > ${q(initial)}; printf 'FIRST-%s\\n' "BUFFER"`);
  const firstState = await until(async () => { const v = (await read(initial)).split('\n'); return v.length === 4 && v; });
  assert.deepEqual(firstState.slice(0, 2), [cwd, 'tty']);
  const firstPid = Number(firstState[2]);
  assert.ok(firstPid > 1);
  assert.match(firstState[3], /^[1-9]\d* [1-9]\d*$/);
  await until(() => termEval(first.cdp, 'document.querySelector(".xterm-rows").innerText.includes("FIRST-BUFFER")'));

  const railWidth = () => ui.evaluate(`${node('#workspace-rail')}.getBoundingClientRect().width`);
  const beforeResize = await railWidth(), terminalWidth = await termEval(first.cdp, 'innerWidth');
  await ui.evaluate(`${node('#resize-workspace')}.focus()`);
  await key(ui.cdp, { key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await until(async () => (await railWidth()) > beforeResize);
  await until(async () => (await termEval(first.cdp, 'innerWidth')) > terminalWidth);
  await line(first.cdp, `while [ "$(stty size)" = ${q(firstState[3])} ]; do sleep .05; done; stty size > ${q(resized)}`);
  assert.notEqual(await until(() => read(resized)), firstState[3]);
  await line(first.cdp, `sh -c 'echo "$$" > "$1"; exec sleep 30' shell-job ${q(job)}`);
  const jobPid = Number(await until(() => read(job)));
  await key(first.cdp, { key: 'c', code: 'KeyC', modifiers: 2, windowsVirtualKeyCode: 67 });
  await gone(jobPid);
  await line(first.cdp, `(sleep .6; echo background-done > ${q(delayed)}) & echo "$$" > ${q(output)}`);
  assert.equal(await until(() => read(output)), String(firstPid));
  await key(first.cdp, { key: 'F6', code: 'F6', modifiers: 10, windowsVirtualKeyCode: 117 });
  await until(() => ui.evaluate(`document.activeElement.id === 'tab-terminal'`));
  await ui.openTool('files');
  await ui.click('#toggle-workspace');
  const disallowed = path.join(f.root, 'hidden-input');
  await line(first.cdp, `echo hidden > ${q(disallowed)}`);
  await ui.preview(b);
  await ui.click('#toggle-workspace');
  assert.equal(await ui.visible('#tab-terminal'), false, 'same cwd does not share chat tabs');
  await ui.openTool('terminal'); await ui.status('Shell running');
  const other = await ui.attachedShell([first.id]);
  const otherState = path.join(f.root, 'other state');
  await line(other.cdp, `printf '%s\\n%s\\n%s\\n' "$PWD" "\${owned-unset}" "$$" > ${q(otherState)}`);
  const [otherCwd, otherVariable, otherPid] = (await until(() => read(otherState))).split('\n');
  assert.equal(otherCwd, cwd);
  assert.equal(otherVariable, 'unset');
  assert.notEqual(otherPid, String(firstPid));
  assert.equal(await termEval(other.cdp, 'document.querySelector(".xterm-rows").innerText.includes("FIRST-BUFFER")'), false);
  await line(other.cdp, `printf 'FINAL-%s\\n' "RESULT"; exit 7`);
  await ui.status('Shell exited with status 7.');
  assert.equal(await termEval(other.cdp, 'document.querySelector(".xterm-rows").innerText.includes("FINAL-RESULT")'), true);
  assert.deepEqual((await ui.targets()).map(target => target.id).sort(), [first.id, other.id].sort());
  await ui.click('#workspace-terminal-restart'); await ui.status('Shell running');
  const restarted = await ui.attachedShell([first.id, other.id]);
  const pidFile = path.join(f.root, 'restarted pid');
  await line(restarted.cdp, `echo "$$" > ${q(pidFile)}`);
  const restartPid = Number(await until(() => read(pidFile)));
  assert.notEqual(restartPid, Number(otherPid));
  const external = spawn('/bin/sleep', ['30']);
  const externalExit = once(external, 'exit');
  t.after(async () => { external.kill(); await externalExit; });
  const canceled = ui.evaluate('workspaceShellPanel.close()');
  await ui.native('Close terminal', 'Cancel');
  assert.equal(await canceled, false);
  assert.equal(await ui.visible('#tab-terminal'), true);
  assert.doesNotThrow(() => process.kill(restartPid, 0));
  await ui.confirm('Close terminal');
  await until(async () => !await ui.visible('#tab-terminal'));
  await gone(restartPid);
  assert.doesNotThrow(() => process.kill(external.pid, 0));
  await ui.preview(a);
  assert.equal(await ui.evaluate(`${node('#tab-files')}.ariaSelected`), 'true');
  await ui.openTool('terminal'); await ui.status('Shell running');
  await ui.clickNativeTerminal();
  await until(() => termEval(first.cdp, 'document.hasFocus()'));
  const returned = path.join(f.root, 'returned');
  await line(first.cdp, `printf '%s\\n%s\\n' "$owned" "$$" > ${q(returned)}`);
  assert.equal(await until(() => read(returned)), `first\n${firstPid}`);
  assert.equal(await read(delayed), 'background-done');
  assert.equal(await read(disallowed), '');
  assert.equal(await termEval(first.cdp, 'document.querySelector(".xterm-rows").innerText.includes("FIRST-BUFFER")'), true);
  assert.deepEqual(await fs.readFile(a.file), journalA);
  assert.deepEqual(await fs.readFile(b.file), journalB);
  assert.deepEqual(await f.lease(cwd, a.id), leaseA);
  assert.deepEqual(await f.lease(cwd, b.id), leaseB);
  assert.equal(f.server.completionCalls, providerCalls);
  await ui.close();
  await gone(firstPid);
});

test('unfiled terminal adopts its own materialized journal; stale leases cannot control it', options, async t => {
  const { fixture: f, launch, picker } = await setup(t);
  const ui = await launch();
  assert.match(await ui.evaluate(`${node('#connection-project')}.textContent`), /launch directory/);
  const stale = await ui.evaluate('window.ompDesktop.workspaceTabState({ cwd: "/tmp" })');
  assert.equal(stale.status, 'unavailable');
  await ui.openTool('terminal'); await ui.status('Shell running');
  const shell = await ui.attachedShell();
  const before = path.join(f.root, 'before journal'), after = path.join(f.root, 'after journal');
  await line(shell.cdp, `kept=yes; printf '%s\\n%s\\n' "$$" "$PWD" > ${q(before)}`);
  const [pid, project] = (await until(() => read(before))).split('\n');
  assert.equal(project, picker);
  const blocked = path.join(f.root, 'modal input');
  await ui.click('#new-chat');
  assert.equal(await ui.visible('#new-chat-workspace'), true);
  await line(shell.cdp, `echo blocked > ${q(blocked)}`);
  await ui.click('#new-chat-workspace [value="cancel"]');
  await ui.evaluate(`${node('#prompt-text')}.focus()`);
  // Read the public binding and replay it only after another binding replaced it.
  const previous = await ui.evaluate('window.ompDesktop.workspaceTabState({handle: undefined})');
  assert.equal(previous.status, 'ready');
  await ui.evaluate(`${node('#prompt-text')}.value = 'Materialize the provisional shell chat';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', {bubbles:true}));`);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate('Boolean(writerPanelHandle && !turnBusy && !identityBlocked)'));
  await ui.status('Shell running');
  assert.equal((await ui.evaluate(`window.ompDesktop.closeWorkspaceTerminal(${q(previous.lease)}, ${q(previous.terminalState.instance)})`)).status, 'unavailable');
  assert.equal((await ui.evaluate(`window.ompDesktop.openWorkspaceTerminal(${q(previous.lease)})`)).status, 'unavailable');
  await line(shell.cdp, `printf '%s\\n%s\\n' "$kept" "$$" > ${q(after)}`);
  assert.equal(await until(() => read(after)), `yes\n${pid}`);
  assert.equal(await read(blocked), '');
  await ui.confirm('Close terminal');
  await gone(Number(pid));
  assert.equal(await ui.evaluate('connected'), true);
});

test('a retained writer and its shell stay separate from a new active workspace', options, async t => {
  const { fixture: f, launch, cwd } = await setup(t);
  const a = await f.seedChat(cwd, { text: 'Seed writer and shell chat' });
  const b = await f.seedChat(f.project('separate retained workspace'), { text: 'Seed independent shell chat' });
  const ui = await launch();
  const pages = async () => (await (await fetch(`http://127.0.0.1:${ui.debugPort}/json/list`)).json())
    .filter(page => page.type === 'page' && page.url.endsWith('/desktop/features/workspace/renderer/index.html'));
  const originalTarget = (await pages())[0].id;
  await ui.preview(a);
  await ui.openTool('terminal'); await ui.status('Shell running');
  const first = await ui.attachedShell();
  const original = path.join(f.root, 'retained original'), returned = path.join(f.root, 'retained return');
  await line(first.cdp, `ownerValue=retained; echo "$$" > ${q(original)}`);
  const originalPid = await until(() => read(original));
  const held = f.server.holdNextReply();
  try {
    await ui.evaluate(`${node('#prompt-text')}.value = 'Hold the original writer';
      ${node('#prompt-text')}.dispatchEvent(new Event('input', {bubbles:true}));`);
    await ui.click('#send-prompt');
    await held.entered;
    await until(() => ui.evaluate('turnBusy && connected && !busy'));
    const group = `#sessions button[data-session-group=${q(b.cwd)}]`;
    if (!await ui.visible(`#sessions button[data-session-id=${q(b.id)}]`)) await ui.click(group);
    await ui.click(`#sessions button[data-session-id=${q(b.id)}]`);
    const target = await until(async () => (await pages()).find(page => page.id !== originalTarget));
    const document = await connect(target.webSocketDebuggerUrl);
    try {
      const evaluate = code => termEval(document, code);
      await until(() => evaluate(`selected?.id === ${q(b.id)} && !busy && !catalogBusy && !${node('#workspace-new-tab')}.disabled`));
      assert.equal(await evaluate(`!!${node('#tab-terminal')}`), false);
      await evaluate(`${node('[data-workspace-tool="terminal"]')}.click()`);
      await until(() => evaluate(`${node('#workspace-terminal-status')}.textContent === 'Shell running'`));
      const second = await ui.attachedShell([first.id]);
      const state = path.join(f.root, 'retained other'), inj = path.join(f.root, 'retained hidden input');
      await line(first.cdp, `echo not-allowed > ${q(inj)}`);
      await line(second.cdp, `printf '%s\\n%s\\n%s\\n' "$PWD" "\${ownerValue-unset}" "$$" > ${q(state)}`);
      const [cwd, variable] = (await until(() => read(state))).split('\n');
      assert.equal(cwd, b.cwd);
      assert.equal(variable, 'unset');
      assert.equal(await read(inj), '');
      await fs.unlink(b.file);
      const removed = await evaluate('window.ompDesktop.workspaceTabState({handle: selected.handle})');
      assert.equal(removed.terminalState.state, 'unavailable');
      assert.ok(removed.terminalState.instance, 'only this old shell remains closable');
      const refused = await evaluate(`window.ompDesktop.layoutWorkspaceTerminal(${q(removed.lease)}, ${q(removed.terminalState.instance)}, {x:1,y:1,width:100,height:100})`);
      assert.equal(refused.status, 'unavailable');
      const close = evaluate(`window.ompDesktop.closeWorkspaceTerminal(${q(removed.lease)}, ${q(removed.terminalState.instance)})`);
      await ui.native('Close terminal', 'Close terminal');
      assert.equal((await close).status, 'closed');
      await evaluate(`${node('#return-to-other-chat')}.click()`);
      await until(() => ui.evaluate('document.hasFocus() && turnBusy && connected'));
      await ui.status('Shell running');
      await ui.clickNativeTerminal();
      await until(() => termEval(first.cdp, 'document.hasFocus()'));
      await line(first.cdp, `printf '%s\\n%s\\n' "$ownerValue" "$$" > ${q(returned)}`);
      assert.equal(await until(() => read(returned)), `retained\n${originalPid}`);
    } finally { document.close(); }
  } finally { held.release(); }
  await until(() => ui.evaluate('connected && !turnBusy'));
});

test('workspace shell sets TERM/COLORTERM, supports clear, Ctrl+L, Ctrl+W/R, and Ctrl+Shift+C/V without killing jobs', options, async t => {
  const { fixture: f, launch } = await setup(t);
  const ui = await launch();
  await ui.openTool('terminal');
  await ui.status('Shell running');
  const shell = await ui.attachedShell();

  // 1. Verify TERM and COLORTERM are set for xterm-256color.
  const envFile = path.join(f.root, 'term-env');
  await line(shell.cdp, `printf '%s\\n%s\\n' "$TERM" "$COLORTERM" > ${q(envFile)}`);
  assert.equal(await until(() => read(envFile)), 'xterm-256color\ntruecolor');

  // 2. Verify `clear` exits 0 and clears prior viewport text.
  const clearStatus = path.join(f.root, 'clear-status');
  await line(shell.cdp, `printf 'CLEAR-%s\\n' 'BEFORE-MARKER'`);
  await until(() => termEval(shell.cdp, 'document.querySelector(".xterm-rows").innerText.includes("CLEAR-BEFORE-MARKER")'));
  await line(shell.cdp, `clear; echo $? > ${q(clearStatus)}`);
  assert.equal(await until(() => read(clearStatus)), '0');
  await until(() => termEval(shell.cdp, '!document.querySelector(".xterm-rows").innerText.includes("CLEAR-BEFORE-MARKER")'));

  // 3. Verify Ctrl+L clears viewport text and keeps shell responsive.
  await line(shell.cdp, `printf 'CTRLL-%s\\n' 'BEFORE-MARKER'`);
  await until(() => termEval(shell.cdp, 'document.querySelector(".xterm-rows").innerText.includes("CTRLL-BEFORE-MARKER")'));
  await key(shell.cdp, { key: 'l', code: 'KeyL', modifiers: 2, windowsVirtualKeyCode: 76 });
  await until(() => termEval(shell.cdp, '!document.querySelector(".xterm-rows").innerText.includes("CTRLL-BEFORE-MARKER")'));

  // 4. Verify Ctrl+W and Ctrl+R stay in the shell (no window close or terminal reload).
  const afterShortcuts = path.join(f.root, 'after-shortcuts');
  await termEval(shell.cdp, 'document.querySelector(".xterm-helper-textarea")?.focus()');
  await shell.cdp.send('Input.insertText', { text: 'echo keep drop' });
  await key(shell.cdp, { key: 'w', code: 'KeyW', modifiers: 2, windowsVirtualKeyCode: 87 });
  await shell.cdp.send('Input.insertText', { text: `> ${q(afterShortcuts)}` });
  await key(shell.cdp, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.equal(await until(() => read(afterShortcuts)), 'keep');
  await key(shell.cdp, { key: 'r', code: 'KeyR', modifiers: 2, windowsVirtualKeyCode: 82 });
  await key(shell.cdp, { key: 'g', code: 'KeyG', modifiers: 2, windowsVirtualKeyCode: 71 });

  // 5. Verify Ctrl+Shift+C copies selection without sending SIGINT to a running job, and Ctrl+Shift+V pastes.
  const jobFile = path.join(f.root, 'copy-job');
  await line(shell.cdp, `printf 'COPY-%s\\n' 'TOKEN-935'; sh -c 'echo "$$" > "$1"; exec sleep 30' copy-job ${q(jobFile)}`);
  const jobPid = Number(await until(() => read(jobFile)));
  await until(() => termEval(shell.cdp, 'document.querySelector(".xterm-rows").innerText.includes("COPY-TOKEN-935")'));
  // Triple-click the row containing COPY-TOKEN-935 to select it in xterm.
  const rowPoint = await termEval(shell.cdp, `(() => {
    const rows = Array.from(document.querySelectorAll('.xterm-rows > div'));
    const row = rows.find(r => r.textContent.includes('COPY-TOKEN-935'));
    if (!row) return null;
    const rect = row.getBoundingClientRect();
    return { x: Math.round(rect.left + 20), y: Math.round(rect.top + rect.height / 2) };
  })()`);
  assert.ok(rowPoint);
  for (let clickCount = 1; clickCount <= 3; ++clickCount) {
    await shell.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount, ...rowPoint });
    await shell.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount, ...rowPoint });
  }
  await key(shell.cdp, { key: 'C', code: 'KeyC', modifiers: 10, windowsVirtualKeyCode: 67 });
  // Foreground job must still be alive (Ctrl+Shift+C must not send SIGINT).
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.doesNotThrow(() => process.kill(jobPid, 0));
  // Now interrupt with plain Ctrl+C and paste into a file with Ctrl+Shift+V.
  await key(shell.cdp, { key: 'c', code: 'KeyC', modifiers: 2, windowsVirtualKeyCode: 67 });
  await gone(jobPid);
  const pastedFile = path.join(f.root, 'pasted-token');
  await line(shell.cdp, `IFS= read -r p; printf '%s' "$p" > ${q(pastedFile)}`);
  await until(() => termEval(shell.cdp, 'document.querySelector(".xterm-rows").innerText.replace(/\\n/g, "").includes("read -r p")'));
  await key(shell.cdp, { key: 'V', code: 'KeyV', modifiers: 10, windowsVirtualKeyCode: 86 });
  await new Promise(resolve => setTimeout(resolve, 200));
  await key(shell.cdp, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  const pastedText = await until(() => read(pastedFile));
  assert.equal(pastedText.split('COPY-TOKEN-935').length - 1, 1);
});
