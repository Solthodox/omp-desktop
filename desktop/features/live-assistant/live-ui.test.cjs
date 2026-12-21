'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const q = JSON.stringify;

test('floating Live assistant opens without startup capture, refuses canceled confirmations, sends typed text and closes cleanly',
  { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let ui, display, callPage;
    t.after(async () => {
      try { callPage?.close(); } catch { /* ignore */ }
      try { await ui?.close(); } catch { /* ignore */ }
      try { await display?.close(); } catch { /* ignore */ }
      try { await fixture.close(); } catch { /* ignore */ }
    });
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\nstt:\n  enabled: false\n');
    const cwd = fixture.project('live-ui');
    const writer = await fixture.cliWriter(cwd);
    try {
      await writer.prompt('Seed the live assistant chat');
      await writer.command('set_session_name', { name: 'Live assistant UI fixture' });
    } finally { await writer.close(); }

    display = await privateDisplay(fixture.root, fixture.env);
    ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
      OMP_LIVE_UI_DEBUG: process.env.OMP_LIVE_UI_DEBUG || '' }, { ...display, cwd,
      binary: process.env.OMP_DESKTOP_TEST_BINARY },
      process.env.OMP_LIVE_UI_DEBUG ? text => process.stderr.write(text) : undefined);
    const read = ui.evaluate;
    await until(() => read('cliReady && !catalogBusy && !busy && Boolean(document.querySelector("#sessions [data-session-id]:not(:disabled)"))'), 25000);
    // Let the initial project startup navigation settle before opening a saved chat.
    await until(() => read('!busy && (connected || Boolean(document.querySelector("#turn-preview")) === false)'), 15000);
    await read('document.querySelector("#sessions [data-session-id]").click()');
    await until(() => read('!busy && !connected && !document.querySelector("#turn-preview").hidden && Boolean(document.querySelector("#live-assistant-btn"))'), 20000);
    assert.equal(await read('document.querySelector("#voice-prompt").getAttribute("aria-label")'), 'Dictate into draft');
    assert.equal(await read('document.querySelector("#live-assistant-btn").getAttribute("title")'), 'Open Live assistant');
    // Composer mic uses the saved writer, asks privately, and never opens the orb or sends.
    await read(`(() => { const input=document.querySelector('#prompt-text');input.value='kept draft';
      input.dispatchEvent(new Event('input',{bubbles:true}));input.setSelectionRange(2,5);
      document.querySelector('#voice-prompt').click(); })()`);
    await display.button(ui.pid, 'Start composer dictation', 'Cancel');
    await until(() => read("dictatePhase === 'idle'"), 10000);
    assert.equal(await read("document.querySelector('#prompt-text').value"), 'kept draft');
    assert.equal(await read("document.querySelector('#live-assistant-btn').getAttribute('aria-pressed') === 'true'"), false);
    assert.equal(await read("Boolean(turnBusy || followUps.hasRows())"), false);
    await read("document.querySelector('#voice-prompt').click()");
    await display.button(ui.pid, 'Start composer dictation', 'Start dictation');
    await until(() => read("dictatePhase === 'idle' && /unavailable/i.test(document.querySelector('#inline-dictation-label').textContent)"), 15000);
    assert.equal(await read("document.querySelector('#prompt-text').value"), 'kept draft');
    await read('document.querySelector("#live-assistant-btn").click()');
    let callTarget;
    try {
      callTarget = await until(async () => (await (await fetch(`http://127.0.0.1:${ui.debugPort}/json/list`)).json())
        .find(item => item.type === 'page' && item.url.endsWith('/desktop/features/live-assistant/renderer/index.html')), 20000);
    } catch (error) {
      const diag = await read(`JSON.stringify({
        turnStatus: document.querySelector('#turn-status')?.textContent,
        connectionStatus: document.querySelector('#connection-status')?.textContent,
        connectionClass: document.querySelector('#connection-status')?.className,
        connected, owner, identityBlocked, selectionProblem, busy,
        highlighted: highlightedHandle, selected: selected?.id || null,
        selectedHandle: selected?.handle || null, unfiled: unfiledPreview,
        opening: liveAssistantOpening,
        preloadOpen: typeof window.ompDesktop.openLiveAssistant,
        fn: typeof openLiveAssistant, control: typeof openControlWriter,
        source: typeof openLiveAssistant === 'function' ? openLiveAssistant.toString().slice(0, 260) : '',
      })`).catch(String);
      throw new Error(`${error.message}: ${diag}`);
    }
    callPage = await connect(callTarget.webSocketDebuggerUrl);
    const callRead = async expression => {
      const { result, exceptionDetails } = await callPage.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      return result.value;
    };
    await until(() => callRead('Boolean(window.ompCall) && document.querySelector("#call-root")?.hidden === false'), 15000);
    const initialState = await callRead('window.ompCall.state()');
    assert.equal(initialState.open, true);
    assert.equal(initialState.voice.active, false);
    assert.equal(initialState.dictation.active, false);
    assert.equal(initialState.voice.phase, 'idle');
    assert.equal(await callRead('document.querySelector("#call-input").placeholder'), 'Control computer');
    assert.equal(await callRead('document.querySelector("#call-input").disabled'), false);
    await until(() => read('document.querySelector("#live-assistant-btn").getAttribute("aria-pressed") === "true"'), 10000);

    // Start call asks for native consent; Cancel must not start audio.
    await callRead('document.querySelector("#call-mic").click()');
    await display.button(ui.pid, 'Start OMP Live call', 'Cancel');
    await until(async () => (await callRead('window.ompCall.state()')).voice.phase === 'idle', 10000);
    assert.equal(await callRead('window.ompCall.state().then(state => state.voice.active)'), false);
    assert.equal(await callRead('document.querySelector("#call-root").dataset.live'), 'false');

    // Drawer exposes distinct Dictate consent; Cancel returns no text and leaves the draft untouched.
    await callRead('document.querySelector("#drawer-toggle").click()');
    await until(() => callRead('document.querySelector("#call-root").dataset.expanded === "true" && !document.querySelector("#call-drawer").hidden'), 10000);
    await callRead(`(() => {
      const service = document.querySelector('#voice-service');
      service.value = 'gemini';
      service.dispatchEvent(new Event('change'));
      document.querySelector('#call-mic').click();
    })()`);
    await until(() => callRead('document.querySelector("#call-status").textContent.includes("OMP_DESKTOP_GEMINI_API_KEY")'), 5000);
    assert.equal(await callRead('window.ompCall.state().then(state => state.voiceService)'), 'omp');
    await callRead(`(() => {
      const service = document.querySelector('#voice-service');
      service.value = 'omp';
      service.dispatchEvent(new Event('change'));
      document.querySelector('#choose-model').click();
    })()`);
    await until(() => read('document.querySelector("#model-options").matches(":popover-open") && document.querySelector("#model-options-title").textContent === "Model"'), 10000);
    assert.equal(await read('document.querySelector("#prompt-text").value'), 'kept draft');
    await read('document.querySelector("#model-options").hidePopover()');
    const screenInput = await callRead(`(() => {
      document.querySelector('#screen-question').value = 'image check';
      document.querySelector('#check-screen').click();
      return document.querySelector('#call-input').value;
    })()`);
    assert.equal(screenInput, '');
    await until(() => callRead('window.ompCall.state().then(state => state.screenShare.phase === "prepared")'), 10000);
    const chooseScreen = () => callPage.send('Runtime.evaluate', {
      expression: 'document.querySelector("#choose-screen").click()', userGesture: true,
    });
    await chooseScreen();
    await display.button(ui.pid, 'Share a screen with OMP', 'Cancel');
    await until(() => callRead('window.ompCall.state().then(state => state.screenShare.phase === "idle")'), 10000);
    assert.equal(fixture.server.lastImageHashes.length, 0);
    await callRead('document.querySelector("#check-screen").click()');
    await until(() => callRead('window.ompCall.state().then(state => state.screenShare.phase === "prepared")'), 10000);
    await chooseScreen();
    await display.button(ui.pid, 'Share a screen with OMP', 'Choose screen');
    await display.button(ui.pid, 'Choose a display', 'Screen');
    try {
      await until(() => callRead('document.querySelector("#screen-note-text").textContent === "RECEIVED_IMAGES:1"'), 15000);
    } catch (cause) {
      throw new Error(JSON.stringify(await callRead('window.ompCall.state().then(state => state.screenShare)')), { cause });
    }
    assert.equal(fixture.server.lastImageHashes.length, 1);
    await callRead('document.querySelector("#watch-screen").click()');
    await until(() => callRead('window.ompCall.state().then(state => state.screenShare.phase === "prepared")'), 10000);
    await chooseScreen();
    await display.button(ui.pid, 'Share a screen with OMP', 'Choose screen');
    await display.button(ui.pid, 'Choose a display', 'Screen');
    await until(() => callRead('document.querySelector("#screen-note-text").textContent === "RECEIVED_IMAGES:1"'), 10000);
    await new Promise(resolve => setTimeout(resolve, 3500));
    assert.equal(await callRead('window.ompCall.state().then(state => state.screenShare.count)'), 1);
    await callRead('document.querySelector("#stop-sharing").click()');
    await until(() => callRead('window.ompCall.state().then(state => state.screenShare.phase === "idle")'), 5000);
    await callRead('document.querySelector("#drawer-dictate").click()');
    await display.button(ui.pid, 'Start OMP Dictation', 'Cancel');
    await until(async () => !(await callRead('window.ompCall.state()')).dictation.active, 10000);
    assert.equal(await callRead('document.querySelector("#call-input").value'), '');
    // Accepting Dictation reaches the real installed OMP RPC with stt.enabled=false and maps a fixed error.
    await callRead('document.querySelector("#drawer-dictate").click()');
    await display.button(ui.pid, 'Start OMP Dictation', 'Start dictation');
    await until(async () => {
      const state = await callRead('window.ompCall.state()');
      return !state.dictation.active && Boolean(state.dictation.error);
    }, 15000);
    const dictationFailure = await callRead('window.ompCall.state().then(state => state.dictation.error)');
    assert.match(dictationFailure, /Dictation is disabled|stt\.enabled/i);
    assert.equal(/PRIVATE|http|api[_-]?key/i.test(dictationFailure), false);
    assert.equal(await callRead('document.querySelector("#call-input").value'), '');
    // Accepting Live reaches the real installed OMP RPC; a missing audio backend maps to bounded guidance.
    await callRead('document.querySelector("#call-mic").click()');
    await display.button(ui.pid, 'Start OMP Live call', 'Start OMP Live');
    await until(async () => {
      const state = await callRead('window.ompCall.state()');
      return !state.ending && !state.voice.active && Boolean(state.voice.error);
    }, 20000);
    const liveFailure = await callRead('window.ompCall.state().then(state => state.voice.error)');
    assert.match(liveFailure, /microphone|audio device/i);
    assert.equal(/PulseAudio|ALSA|PRIVATE|http|api[_-]?key/i.test(liveFailure), false);
    await until(() => callRead('!document.querySelector("#drawer-end").disabled'), 10000);
    await callRead('document.querySelector("#drawer-end").click()');
    try {
      await until(async () => {
        const state = await callRead('window.ompCall.state()');
        return !state.voice.active && state.voice.phase === 'idle' && !state.voice.error;
      }, 15000);
    } catch (cause) {
      throw new Error(JSON.stringify(await callRead('window.ompCall.state().then(({voice, starting, ending, expanded}) => ({voice, starting, ending, expanded}))')), { cause });
    }
    await until(() => callRead('document.querySelector("#call-drawer").hidden'), 10000);

    // Typed Send works without voice, clears only on admission and mirrors the final task reply.
    await callRead(`(() => {
      const input = document.querySelector('#call-input');
      input.value = 'new desktop chat';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await until(() => callRead('document.querySelector("#call-send").hidden === false && document.querySelector("#send-label").textContent === "Send"'), 5000);
    await callRead('document.querySelector("#call-send").click()');
    await until(async () => {
      const state = await callRead('window.ompCall.state()');
      return state.note && state.note.role === 'assistant' && /NEW-DESKTOP-CHAT-REPLY/.test(state.note.text);
    }, 20000);
    assert.equal(await callRead('document.querySelector("#call-input").value'), '');
    await until(() => callRead('document.querySelector("#call-note").hidden === false && /NEW-DESKTOP-CHAT-REPLY/.test(document.querySelector("#note-text").textContent)'), 10000);
    assert.equal(await read('Array.from(document.querySelectorAll("#turns > li[data-role=user]")).some(node => node.textContent.includes("new desktop chat"))'), true);

    // Ctrl+D switches to typing focus without starting another capture; double Escape stops call work locally.
    await callPage.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68, modifiers: 2 });
    await callPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68, modifiers: 2 });
    await until(() => callRead('document.querySelector("#call-root").dataset.mode === "typing" && document.activeElement === document.querySelector("#call-input")'), 5000);
    await callPage.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await callPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await new Promise(resolve => setTimeout(resolve, 150));
    await callPage.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await callPage.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(await callRead('window.ompCall.state().then(state => state.uncertain)'), false);

    // Close destroys only the floating bar and clears sidebar active state.
    assert.equal(await callRead('document.body.textContent.includes("PRIVATE")'), false);
    await callRead('document.querySelector("#drawer-toggle").click()');
    await until(() => callRead('document.querySelector("#call-root").dataset.expanded === "true"'), 5000);
    await callRead('document.querySelector("#drawer-close").click()');
    await until(async () => !(await (await fetch(`http://127.0.0.1:${ui.debugPort}/json/list`)).json())
      .some(item => item.url.endsWith('/desktop/features/live-assistant/renderer/index.html')), 15000);
    await until(() => read('document.querySelector("#live-assistant-btn").getAttribute("aria-pressed") === "false"'), 10000);
    callPage.close();
    callPage = undefined;
});
