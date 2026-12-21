const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const path = require('node:path');
const { until, fixtureWindow } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const run = promisify(execFile);
const runUi = process.platform === 'linux' && process.env.OMP_DESKTOP_UI_TEST === '1';
const omp = process.env.OMP_DESKTOP_TEST_CLI;
const q = JSON.stringify;
const node = id => `document.getElementById(${q(id)})`;
function controls(evaluate) {
  const prop = (id, key) => evaluate(`${node(id)}.${key}`);
  const enabled = id => until(() => evaluate(`!${node(id)}.disabled`));
  const click = async id => { await enabled(id); await prop(id, 'click()'); };
  return { prop, enabled, click };
}

// Only invoked on this fixture's authenticated private X server. GTK may
// delegate the chooser to a portal with a different PID from Electron.
async function folderDialog(env, directory) {
  const drive = args => run('xdotool', args, { env, timeout: 8000 });
  const { stdout } = await drive(['search', '--sync', '--onlyvisible', '--name', '^Choose working folder$']);
  const id = stdout.trim();
  assert.match(id, /^\d+$/);
  await drive(['windowfocus', '--sync', id]);
  if (!directory) return drive(['key', '--clearmodifiers', 'Escape']);
  await drive(['key', '--clearmodifiers', 'ctrl+l']);
  await drive(['type', '--clearmodifiers', '--', directory]);
  await drive(['key', '--clearmodifiers', 'Return']);
}

test('missing CLI recovers; unsupported v1 tool mode fails closed; only the native picker changes project',
  { skip: !runUi, timeout: 60000 }, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omp desktop missing '));
    const first = path.join(home, 'launch folder'), second = path.join(home, 'selected folder');
    fs.mkdirSync(first); fs.mkdirSync(second);
    const env = { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_DATA_HOME: path.join(home, 'data'), XDG_CACHE_HOME: path.join(home, 'cache') };
    let display, window;
    t.after(async () => {
      try { await window?.close(); } finally { try { await display?.close(); } finally { fs.rmSync(home, { recursive: true, force: true }); } }
    });
    display = await privateDisplay(home, env);
    const { DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS } = display;
    window = await fixtureWindow({ ...env, DBUS_SESSION_BUS_ADDRESS }, { DISPLAY, XAUTHORITY, cwd: first });
    const { evaluate, cdp } = window, { prop, click, enabled } = controls(evaluate);
    const openSettings = () => evaluate(`if (!${node('settings')}.open) ${node('settings-summary')}.click()`);
    const folderIs = async cwd => {
      await until(async () => await prop('project-folder', 'title') === cwd);
      assert.equal(await prop('project-folder', 'textContent'), path.basename(cwd));
    };
    await until(async () => (await prop('status', 'textContent')).includes('No OMP CLI found'));
    await until(async () => /No OMP CLI found/.test(await prop('connection-status', 'textContent')) &&
      await evaluate(`${node('connection-status')}.checkVisibility()`));
    await openSettings(); await folderIs(first);
    assert.equal(await evaluate(`!!document.querySelector('#connect-omp, #project-path') ||
      ${node('project-folder')}.matches('input, textarea, [contenteditable=true]')`), false);
    assert.equal(await prop('send-prompt', 'disabled'), true);
    assert.equal(await prop('inspect-workspace', 'disabled'), true);

    // The only synthetic RPC result is an adversarial one: OMP offers an
    // existing journal from a different project. No command may write to it.
    const id = '019b76da-a800-7000-8000-000000000001';
    const journal = path.join(home, `${id}.jsonl`);
    const original = q({ type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: second }) + '\n';
    fs.writeFileSync(journal, original);
    const cli = path.join(home, '.local', 'bin', 'omp'), trace = path.join(home, 'calls.jsonl');
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.writeFileSync(cli, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2);
const log = data => fs.appendFileSync(${q(trace)}, JSON.stringify(data) + '\\n');
if (args[0] === '--version') { log({ probe: true }); console.log('omp/19.4.5'); }
else if (args[0] === 'config') console.log(args[1] === 'path' ? ${q(home)} :
  JSON.stringify({'composer.shape':{value:'box'}, 'auth.secret':{value:'PRIVATE_SENTINEL'}}));
else {
  log({ args, cwd: process.cwd() });
  console.log(JSON.stringify({ type: 'ready', protocolVersion: 1 }));
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const cmd = JSON.parse(line); log({ command: cmd.type });
    console.log(JSON.stringify({type:'response', id:cmd.id, command:cmd.type, success:cmd.type === 'get_state',
      data:{sessionId:${q(id)}, sessionFile:${q(journal)}, messageCount:2, isSettled:true, model:{provider:'fixture',id:'local'}}}));
  });
}
`, { mode: 0o700 });
    const records = () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(s => JSON.parse(s));
    await click('rescan');
    await until(async () => /requires complete OMP RPC v2|different project/i.test(await prop('connection-status', 'textContent')))
      .catch(async error => { throw new Error(`${error.message}: ${await prop('connection-status', 'textContent')}`); });
    assert.equal(await evaluate(`${node('connection-status')}.checkVisibility()`), true);
    assert.equal(await prop('version', 'textContent'), '19.4.5');
    assert.equal(await prop('executable', 'textContent'), cli);
    assert.equal(await prop('send-prompt', 'disabled'), true);
    const launches = records().filter(row => row.args);
    assert.equal(launches.length, 1);
    assert.equal(launches[0].cwd, first);
    assert.deepEqual(launches[0].args.slice(0, 2), ['--mode', 'rpc-ui']);
    assert.ok(!launches[0].args.includes('--resume'));
    const probes = records().filter(row => row.probe).length;
    await cdp.send('Page.reload');
    await until(() => records().filter(row => row.probe).length > probes);
    await enabled('new-chat'); await openSettings(); await folderIs(first);
    await click('rescan'); await enabled('inspect-workspace');
    await click('inspect-workspace');
    await until(async () => await prop('scope-project', 'textContent') === first);
    for (const target of [undefined, second]) {
      await click('choose-project');
      await folderDialog({ ...env, DISPLAY, XAUTHORITY, DBUS_SESSION_BUS_ADDRESS, PATH: process.env.PATH }, target);
      await enabled('choose-project'); await folderIs(target || first);
      await click('inspect-workspace');
      await until(async () => await prop('scope-project', 'textContent') === (target || first) && !await prop('scope-details', 'hidden'));
    }
    assert.equal(await prop('scope-composer', 'textContent'), 'box');
    assert.equal(await evaluate('document.body.innerText.includes("PRIVATE_SENTINEL")'), false);
    assert.deepEqual(records().filter(row => row.args), launches, 'no implicit retry on reload, detect or browse');
    assert.deepEqual(records().filter(row => row.command).map(row => row.command), []);
    assert.equal(fs.readFileSync(journal, 'utf8'), original);
  });

async function exerciseSidebars({ cdp, evaluate }) {
  const rect = id => evaluate(`${node(id)}.getBoundingClientRect().toJSON()`);
  const viewport = width => cdp.send('Emulation.setDeviceMetricsOverride',
    { width, height: 760, deviceScaleFactor: 1, mobile: false });
  const mouse = (type, x, y, buttons) => cdp.send('Input.dispatchMouseEvent',
    { type, x, y, buttons, button: 'left', clickCount: 1 });
  async function pressAt(id, moveTo) {
    const r = await rect(id), x = r.x + r.width / 2, y = r.y + r.height / 2;
    await mouse('mousePressed', x, y, 1);
    if (moveTo !== undefined) await mouse('mouseMoved', moveTo, y, 1);
    await mouse('mouseReleased', moveTo ?? x, y, 0);
  }
  await viewport(1920);
  await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  assert.ok((await rect('toggle-sessions')).left < 24);
  assert.ok((await rect('toggle-workspace')).right > 1896);
  for (const [side, other, sign, min, max] of [
    ['sessions', 'workspace', 1, 196, 420], ['workspace', 'sessions', -1, 224, 728],
  ]) {
    const divider = `resize-${side}`, rail = `${side}-rail`, toggle = `toggle-${side}`;
    const otherWidth = (await rect(`${other}-rail`)).width;
    await pressAt(divider, sign > 0 ? 1 : 1919);
    assert.equal((await rect(rail)).width, min);
    await pressAt(divider, sign > 0 ? 1919 : 1);
    assert.equal((await rect(rail)).width, max);
    const key = sign > 0 ? 'ArrowLeft' : 'ArrowRight';
    await evaluate(`${node(divider)}.focus()`);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key });
    assert.equal((await rect(rail)).width, max - 16);
    await pressAt(toggle);
    assert.equal((await rect(rail)).width, 0);
    assert.equal((await rect(divider)).width, 0);
    assert.equal((await rect(`${other}-rail`)).width, otherWidth);
    await pressAt(toggle);
    assert.equal((await rect(rail)).width, max - 16);
  }
  await viewport(961);
  await until(() => evaluate('document.querySelector(".conversation").clientWidth >= 360 && document.documentElement.scrollWidth === 961'));
  await viewport(580);
  await until(async () => (await rect('sessions-rail')).width === 0);
  await pressAt('toggle-sessions');
  assert.equal((await rect('sessions-rail')).width, 580);
  assert.equal((await rect('resize-sessions')).width, 0);
  await pressAt('toggle-workspace');
  assert.equal((await rect('workspace-rail')).width, 580);
  assert.equal((await rect('sessions-rail')).width, 0);
  assert.equal((await rect('resize-workspace')).width, 0);
  await pressAt('toggle-workspace');
  assert.equal((await rect('workspace-rail')).width, 0);
  await viewport(1920);
  await until(async () => (await rect('workspace-rail')).width === 712);
  assert.equal((await rect('sessions-rail')).width, 404);
  await cdp.send('Emulation.clearDeviceMetricsOverride');
}

test('actual OMP boot writer closes on reload; explicit new chat supports PNG picker, drop, paste and provider errors',
  { skip: !runUi || !omp, timeout: 90000 }, async t => {
    const f = await createResumeFixture(omp);
    fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
    let display, window;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
    const first = f.project('boot'), bin = path.join(f.env.HOME, '.local', 'bin');
    const fileCorpus = path.join(f.root, 'files corpus');
    execFileSync('python3', ['-B', path.resolve(__dirname, '../../../scripts/make_file_fixture.py'), fileCorpus], { env: f.env });
    const north = path.join(fileCorpus, 'North project'), south = path.join(fileCorpus, 'South project');
    fs.mkdirSync(bin, { recursive: true });
    // Observe launches without replacing the CLI or its protocol. exec keeps
    // the PID, so a rendered "disconnected" alone cannot pass the EOF check.
    const pidFile = path.join(f.root, 'writers');
    const quotedCli = `'${omp.replaceAll("'", "'\\''")}'`;
    fs.writeFileSync(path.join(bin, 'omp'), `#!/bin/sh\ncase " $* " in *" --mode rpc-ui "*) echo "$$" >> "$FIXTURE_WRITERS";; esac\nexec ${quotedCli} "$@"\n`, { mode: 0o700 });
    display = await privateDisplay(f.root, f.env);
    window = await fixtureWindow({ ...f.env, PATH: `${bin}:${f.env.PATH}`, OMP_PROFILE: 'qa',
      FIXTURE_WRITERS: pidFile, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd: first });
    const { evaluate, cdp } = window, { prop, click, enabled } = controls(evaluate);
    const writers = () => fs.readFileSync(pidFile, 'utf8').trim().split('\n');
    await enabled('prompt-text').catch(async () => {
      throw new Error(`Automatic chat unavailable: ${await prop('status', 'textContent')} / ${await prop('connection-status', 'textContent')}`);
    });
    assert.doesNotMatch(await evaluate('document.querySelector(".composer").innerText'), /configured tools/i);
    assert.equal(await prop('connection-project', 'textContent'), first);
    assert.equal(f.server.completionCalls, 0);
    const boot = writers();
    assert.equal(boot.length, 1);
    const chatId = await prop('connection-session', 'textContent');
    await exerciseSidebars(window);
    assert.equal(await prop('connection-session', 'textContent'), chatId);
    assert.deepEqual(writers(), boot, 'changing next-chat preference did not replace the writer');
    await click('chat-info-trigger');
    assert.equal(await prop('chat-project', 'checkVisibility()'), true);
    await click('chat-info-trigger');
    await cdp.send('Page.reload');
    await until(() => !fs.existsSync(`/proc/${boot[0]}`));
    await enabled('new-chat');
    assert.equal(await prop('prompt-text', 'disabled'), true);
    await click('new-chat');
    await evaluate(`${node('new-chat-workspace')}.close('cancel')`);
    assert.equal(writers().length, 1);
    const chosenWorkspace = f.project('chosen from new chat');
    await click('new-chat'); await click('new-chat-browse');
    await folderDialog({ ...f.env, ...display, PATH: process.env.PATH }, chosenWorkspace);
    await enabled('prompt-text');
    assert.equal(await prop('connection-project', 'textContent'), chosenWorkspace);
    assert.equal(writers().length, 2);
    assert.equal(f.server.completionCalls, 0);
    await evaluate('document.querySelector("#prompt-text").focus()');
    await cdp.send('Input.insertText', { text: 'Say fixture greeting' });
    const enter = async modifiers => {
      const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers };
      await cdp.send('Input.dispatchKeyEvent', { ...key, type: 'rawKeyDown' });
      await cdp.send('Input.dispatchKeyEvent', { ...key, type: 'char', text: '\r' });
      await cdp.send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
    };
    await enter(8);
    assert.equal(await prop('prompt-text', 'value'), 'Say fixture greeting\n');
    assert.equal(f.server.completionCalls, 0);
    await enter(0);
    await until(() => evaluate('!document.querySelector("#prompt-text").disabled && document.querySelector("#turns").textContent.includes("Hello from OMP.")'));
    await until(() => evaluate('!turnBusy && !admitting'));
    assert.equal(await evaluate('document.querySelector("#turns").textContent.includes("Hello from OMP.")'), true);
    assert.equal(await evaluate('document.querySelector("#turns").textContent.match(/Hello from OMP\\./g).length'), 1);
    assert.equal(await evaluate('document.querySelector("#send-prompt").disabled'), true);
    assert.equal(await prop('jump-reply', 'hidden'), true, 'the jump control stays hidden at the bottom');
    await evaluate('document.querySelector("#prompt-text").focus()');
    await cdp.send('Input.insertText', { text: 'provider failure' });
    await evaluate('document.querySelector("#send-prompt").click()');
    await until(async () => (await prop('turn-status', 'textContent')).includes('HTTP 400'));
    await until(() => evaluate('!turnBusy && !admitting'));
    assert.equal(await evaluate('document.body.innerText.includes("LOCAL_TEST_PRIVATE")'), false);
    await evaluate('document.querySelector("#prompt-text").focus()');
    await cdp.send('Input.insertText', { text: 'check literal markup' });
    await click('send-prompt');
    await until(() => evaluate('Boolean(document.querySelector("#turns .message-body pre code"))'));
    assert.equal(await evaluate('document.querySelector("#turns .message-body pre code").textContent'), '<img src=x onerror=alert(1)>\n');
    assert.equal(await evaluate('document.querySelectorAll("#turns .message-body ul li").length'), 2);
    assert.equal(await evaluate('document.querySelector("#turns .message-body img, #turns .message-body script")'), null);
    await until(() => evaluate('!turnBusy && !admitting'));
    await enabled('prompt-text');
    const northPng = path.join(north, 'nested', 'tile.png');
    const southPng = path.join(south, 'nested', 'tile.png');
    const rootNode = (await cdp.send('DOM.getDocument')).root.nodeId;
    const inputNode = (await cdp.send('DOM.querySelector', { nodeId: rootNode, selector: '#png-picker' })).nodeId;
    await cdp.send('DOM.setFileInputFiles', { nodeId: inputNode, files: [northPng, southPng] });
    await until(async () => await evaluate('document.querySelectorAll("#draft-images .image-tile").length === 2'));
    assert.equal(await evaluate('document.querySelector("#draft-images img").naturalWidth'), 2);
    assert.equal(await evaluate('Array.from(document.querySelectorAll("#draft-images .image-tile button[aria-label^=Open]")).map(button => button.getAttribute("aria-label")).join(" | ")'),
      'Open image 1: tile.png at full size | Open image 2: tile.png at full size');
    await evaluate('document.querySelector("#draft-images .image-tile button").click()');
    assert.equal(await evaluate('document.querySelector("#image-dialog").open'), true);
    assert.equal(await evaluate('document.querySelector("#image-full").naturalHeight'), 1);
    assert.equal(await evaluate('document.querySelector("#image-full").clientWidth > 100'), true);
    assert.equal(await evaluate('(() => { const image = document.querySelector("#image-full"); const canvas = document.createElement("canvas"); canvas.width=2; canvas.height=1; const context=canvas.getContext("2d"); context.drawImage(image,0,0); const pixels=context.getImageData(0,0,2,1).data; return [pixels[0],pixels[1],pixels[2],pixels[3],pixels[7]].join(","); })()'), '255,0,0,255,0');
    await evaluate('document.querySelector("#close-image").click()');
    await evaluate('document.querySelectorAll("#draft-images .image-tile")[1].querySelector("button").click()');
    await until(async () => evaluate('document.querySelector("#image-full").complete && document.querySelector("#image-full").naturalWidth === 2'));
    assert.equal(await evaluate('(() => { const image = document.querySelector("#image-full"); const canvas = document.createElement("canvas"); canvas.width=2; canvas.height=1; const context=canvas.getContext("2d"); context.drawImage(image,0,0); return Array.from(context.getImageData(0,0,2,1).data).join(","); })()'), '0,0,255,255,255,255,0,255');
    await evaluate('document.querySelector("#close-image").click()');
    await evaluate('document.querySelectorAll("#draft-images .image-tile")[1].querySelector("button[aria-label^=Remove]").click()');
    assert.equal(await evaluate('document.querySelectorAll("#draft-images .image-tile").length'), 1);
    await evaluate('document.querySelector("#prompt-text").focus()');
    await cdp.send('Input.insertText', { text: 'image check' });
    await evaluate('document.querySelector("#send-prompt").click()');
    await until(() => evaluate('!document.querySelector("#prompt-text").disabled && document.querySelector("#turns").textContent.includes("RECEIVED_IMAGES:1")'));
    assert.ok((await prop('turns', 'textContent')).includes('RECEIVED_IMAGES:1'));
    assert.equal(f.server.lastImageHashes.length, 1);
    const echo = await evaluate(`(() => { const row = Array.from(document.querySelectorAll("#turns [data-role=user]")).at(-1);
      return row.textContent + (row.querySelector('img')?.src || ''); })()`);
    assert.ok(echo.includes('Attachment unavailable.') || ['png', 'jpeg', 'webp'].some(mime => echo.includes(`data:image/${mime};base64,`)),
      'OMP’s real image echo is displayed or explicitly marked unavailable');
    assert.equal(await evaluate('document.querySelectorAll("#draft-images .image-tile").length'), 0);
    const imageData = JSON.stringify(fs.readFileSync(northPng).toString('base64'));
    const dragFile = `(() => { const bytes = Uint8Array.from(atob(${imageData}), char => char.charCodeAt(0)); const file = new File([bytes], "dropped.png", { type: "image/png" }); const data = new DataTransfer(); data.items.add(file); document.querySelector("#turn-preview").dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })); })()`;
    await evaluate(dragFile);
    await until(async () => await evaluate('document.querySelectorAll("#draft-images .image-tile").length === 1'));
    const pasteFile = `(() => { const bytes = Uint8Array.from(atob(${imageData}), char => char.charCodeAt(0)); const file = new File([bytes], "pasted.png", { type: "image/png" }); const data = new DataTransfer(); data.items.add(file); document.querySelector("#prompt-text").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); })()`;
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1050, height: 470, deviceScaleFactor: 1, mobile: false });
    await until(() => evaluate(`${node('turns')}.scrollHeight > ${node('turns')}.clientHeight + 10`));
    await evaluate(`${node('turns')}.scrollTop = 0`);
    await until(async () => !await prop('jump-reply', 'hidden'));
    await click('jump-reply');
    assert.equal(await prop('jump-reply', 'hidden'), true);
    assert.ok(await evaluate(`${node('turns')}.scrollHeight - ${node('turns')}.clientHeight - ${node('turns')}.scrollTop <= 4`));
    await evaluate(pasteFile);
    await until(async () => await evaluate('document.querySelectorAll("#draft-images .image-tile").length === 2'));
    await evaluate('disconnectChat()');
    await until(() => !fs.existsSync(`/proc/${writers()[1]}`));
    await enabled('new-chat');
    await enabled('prompt-text');
    assert.match(await prop('chat-state', 'textContent'), /Read-only/);
    assert.equal(await prop('send-prompt', 'disabled'), false);
    assert.equal(await prop('draft-images', 'childElementCount'), 2);
    assert.ok((await prop('turns', 'textContent')).includes('RECEIVED_IMAGES:1'));
    assert.equal(writers().length, 2, 'Disconnect leaves the window disconnected');
  });

test('startup detection overlaps initial load once and runs fresh detection on reload', {
  skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 90000,
}, async t => {
  const f = await createResumeFixture(omp);
  let display, ui;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = f.project('startup-detect');
  const binDir = path.join(f.root, 'wrapped-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const versionLog = path.join(f.root, 'version-calls.log');
  const rpcLog = path.join(f.root, 'rpc-calls.log');
  const wrapper = path.join(binDir, 'omp');
  fs.writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" --version "*) echo "1" >> ${JSON.stringify(versionLog)} ;;
  *" --mode rpc-ui "*) echo "1" >> ${JSON.stringify(rpcLog)} ;;
esac
exec ${JSON.stringify(omp)} "$@"
`, { mode: 0o755 });
  const countLines = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0;
  display = await privateDisplay(f.root, f.env);
  ui = await fixtureWindow({
    ...f.env,
    PATH: `${binDir}:${f.env.PATH}`,
    OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
  }, { ...display, cwd });
  await until(() => ui.evaluate('connected && !busy && !document.querySelector("#prompt-text").disabled'), 25000);
  const bootVersions = countLines(versionLog);
  const bootRpcs = countLines(rpcLog);
  assert.equal(bootVersions, 1, 'untargeted boot runs exactly one --version detection');
  assert.equal(bootRpcs, 1, 'untargeted boot starts exactly one RPC writer');
  assert.equal(f.server.completionCalls, 0);

  // Reload must run a fresh detection, not reuse the initial boot promise.
  await ui.cdp.send('Page.reload');
  await until(() => ui.evaluate('typeof cliReady !== "undefined" && cliReady && !busy'), 25000);
  assert.equal(countLines(versionLog), bootVersions + 1, 'reload triggers a fresh --version detection');
});
