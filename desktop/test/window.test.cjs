const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const { port, connect, until, fixtureWindow } = require('./helpers/electron-window.cjs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');


const runUi = process.platform === 'linux' && Boolean(process.env.DISPLAY) &&
  process.env.OMP_DESKTOP_UI_TEST === '1';
test('actual Electron window discovers and inspects selected CLI scope',
  { skip: !runUi, timeout: 30000 }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omp desktop window '));
    const electron = require('electron');
    const project = path.resolve(__dirname, '../..');
    const cdport = await port();
    const env = { PATH: '/usr/bin:/bin', HOME: home,
      XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
      XDG_CACHE_HOME: path.join(home, 'cache'), DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY || '', NO_COLOR: '1' };
    // This is only an isolated development test. The Electron npm binary's setuid
    // helper is not installed by a system package on many Linux workstations.
    const child = spawn(electron, [`--remote-debugging-port=${cdport}`, `--user-data-dir=${path.join(home, 'chrome')}`,
      '--no-sandbox', project], {
      cwd: project, env, stdio: 'ignore',
    });
    let cdp;
    try {
      const target = await until(async () => {
        const response = await fetch(`http://127.0.0.1:${cdport}/json/list`, { signal: AbortSignal.timeout(500) });
        const tabs = await response.json();
        return tabs.find(tab => tab.type === 'page' && tab.url.endsWith('/desktop/renderer/index.html'));
      });
      cdp = await connect(target.webSocketDebuggerUrl);
      const evaluate = async expression => (await cdp.send('Runtime.evaluate', {
        expression, returnByValue: true,
      })).result.value;
      await until(async () => (await evaluate('document.querySelector("#status").textContent')).includes('No OMP CLI found'));
      assert.equal(await evaluate('document.querySelector("#choose-project").getBoundingClientRect().bottom < 540'), true);
      assert.equal(await evaluate('document.querySelector("#project-path").getBoundingClientRect().bottom < 540'), true);
      assert.equal(await evaluate('document.querySelector("#details").hidden'), true);
      assert.equal(await evaluate('document.querySelector("#inspect-workspace").disabled'), true);
      const cli = path.join(home, '.local', 'bin', 'omp');
      fs.mkdirSync(path.dirname(cli), { recursive: true });
      fs.writeFileSync(cli, '#!/bin/sh\nprintf "omp/19.4.4\\n"\n', { mode: 0o700 });
      await evaluate('document.querySelector("#rescan").click()');
      await until(async () => (await evaluate('document.querySelector("#status").textContent')) === 'OMP is available');
      assert.equal(await evaluate('document.querySelector("#version").textContent'), '19.4.4');
      assert.equal(await evaluate('document.querySelector("#executable").textContent'), cli);
      assert.equal(await evaluate('document.querySelector("#details").hidden'), false);
      fs.writeFileSync(cli, '#!/bin/sh\nprintf "omp/20.1.0\\n"\n', { mode: 0o700 });
      await evaluate('document.querySelector("#rescan").click()');
      await until(async () => (await evaluate('document.querySelector("#version").textContent')) === '20.1.0');
      const first = path.join(home, 'first project');
      const second = path.join(home, 'second project');
      fs.mkdirSync(first);
      fs.mkdirSync(second);
      fs.writeFileSync(cli, [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then printf "omp/20.1.0\\n"; exit 0; fi',
        'profile=inherited',
        'if [ "$1" = "--profile" ]; then profile="$2"; shift 2; fi',
        'if [ "$1" = "--mode" ] && [ "$2" = "rpc-ui" ]; then',
        '  printf "%s\\n" "$$" > "$HOME/omp-rpc-pid"',
        '  printf \'{"type":"ready","protocolVersion":1}\\n\'',
        '  while IFS= read -r command; do',
        '    case "$command" in',
        '      *desktop-prompt-2*)',
        '        printf \'{"type":"response","id":"desktop-prompt-2","command":"prompt","success":true,"data":{"agentInvoked":true}}\\n\'',
        '        printf \'{"type":"prompt_result","id":"desktop-prompt-2","agentInvoked":true,"status":"error","sessionSettled":true,"error":{"httpStatus":404,"message":"PRIVATE_PROVIDER_SENTINEL"}}\\n\'',
        '        ;;',
        '      *desktop-prompt-*)',
        '        printf "%s\\n" "$command" > "$HOME/rpc-last-prompt.json"',
        '        printf \'{"type":"response","id":"desktop-prompt-1","command":"prompt","success":true,"data":{"agentInvoked":true}}\\n\'',
        '        printf \'{"type":"message_update","messageId":"assistant-1","message":{"role":"assistant"},"assistantMessageEvent":{"type":"text_delta","delta":"Hello "}}\\n\'',
        '        printf \'{"type":"message_update","messageId":"assistant-1","message":{"role":"assistant"},"assistantMessageEvent":{"type":"text_delta","delta":"from OMP."}}\\n\'',
        '        printf \'{"type":"message_end","messageId":"assistant-1","message":{"role":"assistant","content":[{"type":"text","text":"Hello from OMP."}]}}\\n\'',
        '        printf \'{"type":"prompt_result","id":"desktop-prompt-1","agentInvoked":true,"status":"completed","sessionSettled":true}\\n\'',
        '        ;;',
        '      *) printf \'{"type":"response","id":"desktop-state-1","command":"get_state","success":true,"data":{"sessionId":"test-session","model":{"provider":"test","id":"small"},"systemPrompt":"SENTINEL_PRIVATE"}}\\n\' ;;',
        '    esac',
        '  done',
        '  printf "closed\\n" > "$HOME/omp-rpc-closed"',
        '  exit 0',
        'fi',
        'if [ "$1" = "config" ] && [ "$2" = "path" ]; then printf "%s/.omp/%s/agent\\n" "$HOME" "$profile"; exit 0; fi',
        'shape=box',
        'case "$(pwd)" in *"second project"*) shape=rail;; esac',
        'if [ "$profile" = "beta" ]; then shape=field; fi',
        `if [ "$1" = "config" ] && [ "$2" = "list" ]; then printf '{"composer.shape":{"value":"%s"},"theme.dark":{"value":"titanium"},"auth.secret":{"value":"SENTINEL_PRIVATE"}}\\n' "$shape"; exit 0; fi`,
        'exit 2',
      ].join('\n') + '\n', { mode: 0o700 });
      await evaluate('document.querySelector("#project-path").focus()');
      await cdp.send('Input.insertText', { text: first });
      await until(async () => await evaluate('!document.querySelector("#inspect-workspace").disabled'));
      await evaluate('document.querySelector("#refresh-sessions").click()');
      await until(async () => /unavailable|unsupported|not supported/i.test(
        await evaluate('document.querySelector("#session-list-status").textContent')));
      assert.equal(await evaluate('document.querySelector("#sessions").childElementCount'), 0);
      await evaluate('document.querySelector("#inspect-workspace").click()');
      await until(async () => await evaluate('document.querySelector("#scope-composer").textContent') === 'box');
      assert.equal(await evaluate('document.querySelector("#scope-project").textContent'), first);
      assert.equal(await evaluate('document.body.innerText.includes("SENTINEL_PRIVATE")'), false);
      await evaluate('document.querySelector("#project-path").focus()');
      await evaluate('document.querySelector("#project-path").select()');
      await cdp.send('Input.insertText', { text: second });
      assert.equal(await evaluate('document.querySelector("#project-path").value'), second);
      await until(async () => await evaluate('document.querySelector("#scope-details").hidden'));
      await evaluate('document.querySelector("#inspect-workspace").click()');
      await until(async () => await evaluate('document.querySelector("#scope-composer").textContent') === 'rail');
      assert.equal(await evaluate('document.querySelector("#scope-project").textContent'), second);
      const corpus = path.join(home, 'git corpus');
      require('node:child_process').execFileSync('python3',
        ['-B', 'scripts/make_git_fixture.py', corpus], { cwd: project, timeout: 15000 });
      const primary = path.join(corpus, 'Primary project');
      await evaluate('document.querySelector("#project-path").focus()');
      await evaluate('document.querySelector("#project-path").select()');
      await cdp.send('Input.insertText', { text: primary });
      await evaluate('document.querySelector("#refresh-git").click()');
      await until(async () => (await evaluate('document.querySelector("#git-status").textContent')).includes('4 changed file'));
      assert.equal(await evaluate('document.querySelector("#git-files").textContent.includes("old-name.txt → new-name.txt")'), true);
      await evaluate('Array.from(document.querySelectorAll("#git-files button")).find(b => b.dataset.path === "split hunks.txt").click()');
      await until(async () => (await evaluate('document.querySelector("#git-staged").textContent')).includes('+index: selected'));
      assert.equal(await evaluate('document.querySelector("#git-unstaged").textContent.includes("+working: pending")'), true);
      const plain = path.join(corpus, 'Plain project');
      await evaluate('document.querySelector("#project-path").focus()');
      await evaluate('document.querySelector("#project-path").select()');
      await cdp.send('Input.insertText', { text: plain });
      assert.equal(await evaluate('document.querySelector("#git-preview").hidden'), true);
      await evaluate('document.querySelector("#refresh-git").click()');
      await until(async () => (await evaluate('document.querySelector("#git-status").textContent')).includes('not a Git repository'));
      const fileCorpus = path.join(home, 'files corpus');
      require('node:child_process').execFileSync('python3',
        ['-B', 'scripts/make_file_fixture.py', fileCorpus], { cwd: project, timeout: 15000 });
      const north = path.join(fileCorpus, 'North project');
      const south = path.join(fileCorpus, 'South project');
      await evaluate('document.querySelector("#project-path").focus()');
      await evaluate('document.querySelector("#project-path").select()');
      await cdp.send('Input.insertText', { text: north });
      await evaluate('document.querySelector("#tab-files").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('1 entries'));
      await evaluate('document.querySelector("#files-list button").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('4 entries'));
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent === "guide.txt").click()');
      await until(async () => (await evaluate('document.querySelector("#file-text").textContent')).includes('NORTH-FILE-MARKER'));
      assert.equal(await evaluate('document.querySelector("#file-preview script") === null'), true);
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent === "tile.png").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('2 × 1'));
      assert.equal(await evaluate('(() => { const image = document.querySelector("#file-image"); const canvas = document.createElement("canvas"); canvas.width = 2; canvas.height = 1; const context = canvas.getContext("2d"); context.drawImage(image, 0, 0); return Array.from(context.getImageData(0, 0, 1, 1).data).join(","); })()'), '255,0,0,255');
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent.includes("escape-link")).click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('Symlinks are not previewed'));
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent === "binary.bin").click()');
      await until(async () => (await evaluate('document.querySelector("#file-note").textContent')).includes('Binary or non-UTF-8'));
      await evaluate('document.querySelector("#project-path").focus()');
      await evaluate('document.querySelector("#project-path").select()');
      await cdp.send('Input.insertText', { text: south });
      assert.equal(await evaluate('document.querySelector("#file-preview").hidden'), true);
      await evaluate('document.querySelector("#refresh-files").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('1 entries'));
      await evaluate('document.querySelector("#files-list button").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('2 entries'));
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent === "guide.txt").click()');
      await until(async () => (await evaluate('document.querySelector("#file-text").textContent')).includes('SOUTH-FILE-MARKER'));
      assert.equal(await evaluate('document.querySelector("#file-text").textContent.includes("NORTH-FILE-MARKER")'), false);
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent === "tile.png").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('2 × 1'));
      assert.equal(await evaluate('(() => { const image = document.querySelector("#file-image"); const canvas = document.createElement("canvas"); canvas.width = 2; canvas.height = 1; const context = canvas.getContext("2d"); context.drawImage(image, 0, 0); return Array.from(context.getImageData(0, 0, 2, 1).data).join(","); })()'),
        '0,0,255,255,255,255,0,255');
      fs.unlinkSync(path.join(south, 'nested', 'guide.txt'));
      await evaluate('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent === "guide.txt").click()');
      await until(async () => (await evaluate('document.querySelector("#files-status").textContent')).includes('no longer exists'));
      await evaluate('document.querySelector("#tab-git").click()');
      assert.equal(await evaluate('document.querySelector("#git-panel").hidden'), false);
      await evaluate('document.querySelector("#project-path").focus()');
      await evaluate('document.querySelector("#project-path").select()');
      await cdp.send('Input.insertText', { text: first });
      await evaluate('document.querySelector("#connect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Connected to the installed OMP');
      assert.equal(await evaluate('document.querySelector("#connection-session").textContent'), 'test-session');
      assert.equal(await evaluate('document.querySelector("#connection-model").textContent'), 'test/small');
      assert.equal(await evaluate('document.querySelector("#project-path").disabled'), true);
      assert.equal(await evaluate('document.body.innerText.includes("SENTINEL_PRIVATE")'), false);
      await evaluate('document.querySelector("#disconnect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Disconnected from OMP.');
      assert.equal(await evaluate('document.querySelector("#project-path").disabled'), false);
      assert.equal(fs.readFileSync(path.join(home, 'omp-rpc-closed'), 'utf8').trim(), 'closed');
      fs.rmSync(path.join(home, 'omp-rpc-closed'));
      await evaluate('document.querySelector("#connect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Connected to the installed OMP');
      await cdp.send('Page.reload');
      await until(async () => fs.existsSync(path.join(home, 'omp-rpc-closed')));
      await until(async () => (await evaluate('document.querySelector("#status").textContent')) === 'OMP is available');
      await evaluate('document.querySelector("#project-path").focus()');
      await cdp.send('Input.insertText', { text: first });
      await evaluate('document.querySelector("#connect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Connected to the installed OMP');
      await evaluate('document.querySelector("#disconnect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Disconnected from OMP.');
      await evaluate('document.querySelector("#text-only-mode").click()');
      await evaluate('document.querySelector("#connect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Connected to the installed OMP');
      assert.equal(await evaluate('document.querySelector("#turn-preview").hidden'), false);
      await evaluate('document.querySelector("#prompt-text").focus()');
      await cdp.send('Input.insertText', { text: 'Say fixture greeting' });
      await evaluate('document.querySelector("#send-prompt").click()');
      await until(async () => (await evaluate('document.querySelector("#turn-status").textContent')).includes('session settled'))
        .catch(async error => { throw new Error(`${error.message}: ${await evaluate('document.querySelector("#turn-status").textContent')}`); });
      assert.equal(await evaluate('document.querySelector("#turns").textContent.includes("Hello from OMP.")'), true);
      assert.equal(await evaluate('document.querySelector("#turns").textContent.match(/Hello from OMP\\./g).length'), 1);
      assert.equal(await evaluate('document.querySelector("#send-prompt").disabled'), true);
      assert.equal(await evaluate('document.querySelector("#jump-reply").disabled'), false);
      await evaluate('document.querySelector("#jump-reply").click()');
      assert.equal(await evaluate('document.activeElement === document.querySelector("#turns li:last-child")'), true);
      await evaluate('document.querySelector("#prompt-text").focus()');
      await cdp.send('Input.insertText', { text: 'provider failure' });
      await evaluate('document.querySelector("#send-prompt").click()');
      await until(async () => (await evaluate('document.querySelector("#turn-status").textContent')).includes('HTTP 404'));
      assert.equal(await evaluate('document.body.innerText.includes("PRIVATE_PROVIDER_SENTINEL")'), false);
      await evaluate('document.querySelector("#disconnect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Disconnected from OMP.');
      await evaluate('document.querySelector("#connect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Connected to the installed OMP');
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
      await until(async () => (await evaluate('document.querySelector("#turn-status").textContent')).includes('session settled'));
      const sent = JSON.parse(fs.readFileSync(path.join(home, 'rpc-last-prompt.json'), 'utf8'));
      assert.equal(sent.images.length, 1);
      assert.equal(sent.images[0].data, fs.readFileSync(northPng).toString('base64'));
      assert.equal(await evaluate('document.querySelectorAll("#turns .image-tile").length'), 1);
      assert.equal(await evaluate('document.querySelectorAll("#draft-images .image-tile").length'), 0);
      const imageData = JSON.stringify(fs.readFileSync(northPng).toString('base64'));
      const dragFile = `(() => { const bytes = Uint8Array.from(atob(${imageData}), char => char.charCodeAt(0)); const file = new File([bytes], "dropped.png", { type: "image/png" }); const data = new DataTransfer(); data.items.add(file); document.querySelector("#turn-preview").dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true })); })()`;
      await evaluate(dragFile);
      await until(async () => await evaluate('document.querySelectorAll("#draft-images .image-tile").length === 1'));
      const pasteFile = `(() => { const bytes = Uint8Array.from(atob(${imageData}), char => char.charCodeAt(0)); const file = new File([bytes], "pasted.png", { type: "image/png" }); const data = new DataTransfer(); data.items.add(file); document.querySelector("#prompt-text").dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); })()`;
      await evaluate(pasteFile);
      await until(async () => await evaluate('document.querySelectorAll("#draft-images .image-tile").length === 2'));
      await evaluate('document.querySelector("#disconnect-omp").click()');
      await until(async () => (await evaluate('document.querySelector("#connection-status").textContent')) === 'Disconnected from OMP.');
      if (process.env.OMP_DESKTOP_TEST_CLI) {
        // Replace only the executable created by this test. Detection now probes
        // the same installed ELF used by the export oracle.
        fs.unlinkSync(cli);
        fs.symlinkSync(process.env.OMP_DESKTOP_TEST_CLI, cli);
        const fixture = path.join(home, 'corpus');
        require('node:child_process').execFileSync('python3',
          ['-B', 'scripts/make_session_fixture.py', fixture], { cwd: project });
        fs.renameSync(path.join(fixture, 'home', '.omp'), path.join(home, '.omp'));
        await evaluate('document.querySelector("#rescan").click()');
        await until(async () => await evaluate('document.querySelector("#executable").textContent') ===
          fs.realpathSync(cli));
        await evaluate(`document.querySelector("#profile-mode").value = "default";
          document.querySelector("#profile-mode").dispatchEvent(new Event("change"));
          document.querySelector("#refresh-sessions").click()`);
        await until(async () => await evaluate('document.querySelector("#sessions").children.length') === 3);
        const listed = await evaluate('document.querySelector("#sessions").textContent');
        for (const { id, title, cwd } of JSON.parse(fs.readFileSync(path.join(fixture, 'manifest.json'))).sessions) {
          assert.ok(listed.includes(id) && listed.includes(title) && listed.includes(cwd));
        }
        assert.equal(await evaluate('document.querySelector("#send-prompt").disabled'), true);
      }
    } finally {
      cdp?.close();
      if (child.exitCode === null) {
        child.kill();
        await new Promise(resolve => child.once('close', resolve));
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

test('real window refuses a held writer, retries the same chat and opens a separate new chat', {
  skip: !runUi || !process.env.OMP_DESKTOP_TEST_CLI, timeout: 90000,
}, async () => {
  const omp = process.env.OMP_DESKTOP_TEST_CLI;
  const { createResumeFixture } = require('./helpers/resume-fixture.cjs');
  const fixture = await createResumeFixture(omp);
  let window, held;
  try {
    const north = await fixture.project('north');
    const thread = await fixture.seedChat(north, { text: 'North desktop saved greeting' });
    held = await fixture.cliWriter(north, thread.file);
    await held.prompt('Claim this CLI writer');
    const bin = path.join(fixture.env.HOME, '.local/bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(omp, path.join(bin, 'omp'));
    window = await fixtureWindow(fixture.env);
    const { evaluate } = window;
    const text = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).textContent`);
    const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await until(async () => (await text('#status')).includes('OMP is available'));
    await evaluate(`document.querySelector('#project-path').value=${JSON.stringify(north)};
      document.querySelector('#project-path').dispatchEvent(new Event('input'));
      document.querySelector('#profile-mode').value='named';
      document.querySelector('#profile-mode').dispatchEvent(new Event('change'));
      document.querySelector('#profile-name').value='qa';
      document.querySelector('#profile-name').dispatchEvent(new Event('input'));`);
    await click('#refresh-sessions');
    await until(async () => (await text('#sessions')).includes(thread.id));
    await click('#sessions button');
    await until(async () => (await text('#connection-status')).includes('Retry after closing the other writer'));
    assert.equal(await evaluate(`document.querySelector('#send-prompt').disabled`), true);
    await held.close(); held = undefined;
    await click('#sessions button');
    await until(async () => (await text('#connection-session')) === thread.id);
    assert.ok((await text('#turns')).includes('North desktop saved greeting'));
    await click('#disconnect-omp');
    await until(async () => (await text('#connection-status')) === 'Disconnected from OMP.');
    await click('#new-chat');
    await until(async () => (await text('#connection-status')) === 'Connected to the installed OMP');
    const fresh = await text('#connection-session');
    assert.notEqual(fresh, thread.id);
    assert.equal(await text('#turns'), '');
    await evaluate(`document.querySelector('#prompt-text').value='Desktop-created greeting';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input'));`);
    await click('#send-prompt');
    await until(async () => (await text('#sessions')).includes(fresh));
    assert.ok((await text('#sessions')).includes(thread.id));
    await click('#disconnect-omp');
    await until(async () => (await text('#connection-status')) === 'Disconnected from OMP.');
  } finally { await window?.close(); await held?.close(); await fixture.close(); }
});
