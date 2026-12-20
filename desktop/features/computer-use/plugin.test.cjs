'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { createComputerUseFixture } = require('../../test/helpers/computer-use-fixture.cjs');
const { createPtyTransport } = require('../chat/interactive/pty-transport.cjs');
const { profileArgs } = require('../workspace/workspace.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const helperSource = process.env.OMP_COMPUTER_USE_LINUX_BIN;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fakePi() {
  const tools = [];
  const handlers = new Map();
  return {
    pi: { registerTool: tool => tools.push(tool), on: (event, handler) => handlers.set(event, handler), logger: console },
    tools,
    handlers,
  };
}

function mainContext(sessionId = 'sess-1') {
  return {
    agent: { kind: 'main' },
    mode: 'tui',
    hasUI: true,
    sessionManager: { getSessionId: () => sessionId },
  };
}

test('managed Desktop marker makes the linked CLI entry inert', async () => {
  const previous = process.env.OMP_DESKTOP_COMPUTER_USE;
  process.env.OMP_DESKTOP_COMPUTER_USE = 'managed';
  try {
    const { default: register } = await import('./plugin/index.mjs');
    const { pi, tools, handlers } = fakePi();
    register(pi);
    assert.equal(tools.length, 0);
    assert.equal(handlers.size, 0);
  } finally {
    if (previous === undefined) delete process.env.OMP_DESKTOP_COMPUTER_USE;
    else process.env.OMP_DESKTOP_COMPUTER_USE = previous;
  }
});

test('shared registration exposes one closed tool with dynamic approval and main-agent lifecycle', async () => {
  const { registerComputerUse, TOOL_NAME, TOOL_PARAMETERS_SCHEMA, validateToolParams } = await import('./plugin/tool.mjs');
  const { pi, tools, handlers } = fakePi();
  const sent = [];
  const transport = {
    ready: payload => sent.push(['ready', payload]),
    begin: payload => sent.push(['begin', payload]),
    end: payload => sent.push(['end', payload]),
    cancel: payload => sent.push(['cancel', payload]),
    call: async payload => {
      sent.push(['call', payload]);
      const result = payload.params?.action === 'screenshot'
        ? { content: [{ type: 'text', text: '{"ok":true}' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] }
        : { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
      return result;
    },
    close: async () => sent.push(['close']),
  };
  const registration = registerComputerUse(pi, transport);
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.loadMode, 'essential');
  assert.equal(tool.parameters.additionalProperties, false);
  assert.deepEqual([...tool.parameters.properties.action.enum], [...TOOL_PARAMETERS_SCHEMA.properties.action.enum]);
  assert.equal(tool.approval({ action: 'get_app_state' }), 'read');
  assert.equal(tool.approval({ action: 'screenshot' }), 'read');
  assert.equal(tool.approval({ action: 'set_value' }), 'exec');
  assert.equal(tool.approval({ action: 'nonsense' }), 'exec');
  assert.equal(tool.approvalCacheTargets, undefined);
  assert.deepEqual(handlers.size, 5);

  const ctx = mainContext('sess-1');
  handlers.get('session_start')({}, ctx);
  assert.equal(registration.sessionReady, true);
  assert.equal(sent.at(-1)[0], 'ready');
  assert.equal(sent.at(-1)[1].sessionId, 'sess-1');
  handlers.get('before_agent_start')({ reason: 'prompt' }, ctx);
  assert.equal(registration.epoch, 1);
  handlers.get('before_agent_start')({ reason: 'steer' }, ctx);
  assert.equal(registration.epoch, 2);
  handlers.get('before_agent_start')({ reason: 'revive' }, ctx);
  assert.equal(registration.epoch, 2);
  handlers.get('before_agent_start')({ reason: 'follow-up' }, ctx);
  assert.equal(registration.epoch, 3);
  handlers.get('agent_end')({}, ctx);
  assert.deepEqual(sent.at(-1)[1], { epoch: 3, sessionId: 'sess-1', reason: 'agent_end', ctx });
  handlers.get('session_switch')({}, ctx);
  assert.equal(sent.at(-1)[1].reason, 'session_switch');
  assert.equal(registration.epoch, 4);
  const beforeShutdown = sent.length;
  handlers.get('session_shutdown')({}, ctx);
  assert.equal(sent[beforeShutdown][0], 'end');
  await sleep(0);
  assert.equal(sent.at(-1)[0], 'close');

  // Subagent calls never reach the transport or consent path.
  const subCtx = { ...ctx, agent: { kind: 'subagent' } };
  const subResult = await tool.execute('call-sub', { action: 'list_windows' }, undefined, undefined, subCtx);
  assert.equal(subResult.isError, true);
  assert.equal(sent.filter(item => item[0] === 'call').length, 0);
  // Extra fields and malformed actions are rejected before transport dispatch.
  const invalid = await tool.execute('call-invalid', { action: 'list_windows', extra: true }, undefined, undefined, ctx);
  assert.equal(invalid.isError, true);
  assert.equal(sent.filter(item => item[0] === 'call').length, 0);
  // Valid calls are filtered to bounded text and at most one PNG image block.
  const shot = await tool.execute('call-shot', { action: 'screenshot' }, undefined, undefined, ctx);
  assert.equal(shot.isError, undefined);
  assert.equal(shot.content.filter(block => block.type === 'image').length, 1);
  assert.equal(shot.content.some(block => block.type === 'text' && block.text.includes('aGVsbG8=')), false);
  const ok = await tool.execute('call-list', { action: 'list_windows' }, undefined, undefined, ctx);
  assert.equal(ok.isError, undefined);
  assert.equal(validateToolParams({ action: 'list_windows', extra: 1 }).ok, false);
  assert.equal(validateToolParams({ action: 'drag', observation_id: 'obs-1', start_x: 1, start_y: 2, end_x: 3, end_y: 4 }).ok, true);
});

test('real OMP interactive CLI: plugin link, consent deny/allow, control deny/allow, busy lock, fresh turns and real effect',
  { skip: !omp || !helperSource || process.platform !== 'linux', timeout: 150000 }, async () => {
  let fixture, resume, transport, lockHolder;
  try {
    fixture = await createComputerUseFixture({ wm: 'auto' });
    resume = await createResumeFixture(omp);
    fs.appendFileSync(path.join(resume.agent, 'config.yml'), '\nsetupVersion: 3\n');
    const wrapper = fixture.sandboxHelper(fs.realpathSync(helperSource));
    const env = {
      ...resume.env,
      DISPLAY: fixture.env.DISPLAY,
      XAUTHORITY: fixture.env.XAUTHORITY,
      DBUS_SESSION_BUS_ADDRESS: fixture.env.DBUS_SESSION_BUS_ADDRESS,
      AT_SPI_BUS_ADDRESS: fixture.env.AT_SPI_BUS_ADDRESS,
      GSETTINGS_BACKEND: fixture.env.GSETTINGS_BACKEND,
      OMP_COMPUTER_USE_LINUX_BIN: wrapper,
    };
    const pluginDir = path.resolve(__dirname, 'plugin');
    const linked = spawnSync(omp, ['plugin', 'link', pluginDir], {
      env: { ...env, OMP_PROFILE: 'qa' }, cwd: resume.root, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(linked.status, 0, linked.stderr || linked.stdout);
    assert.match(linked.stdout, /Linked computer-use-linux/);

    transport = await createPtyTransport({
      executable: omp, cwd: resume.project('cu-cli'), args: profileArgs({ mode: 'named', name: 'qa' }),
      env, rows: 44, cols: 130,
    });
    let output = '';
    transport.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
    transport.stderr.on('data', chunk => { output += chunk.toString('utf8'); });
    await sleep(5500);

    const dialogs = [];
    async function runTurn(promptText, { expectedDialogs = [], marker, timeout = 25000 }) {
      const start = output.length;
      transport.write(promptText + ' ');
      await sleep(200);
      transport.write('\r');
      const handled = new Set();
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        await sleep(150);
        for (let i = 0; i < expectedDialogs.length; i += 1) {
          if (handled.has(i)) continue;
          const item = expectedDialogs[i];
          const dialogIndex = output.indexOf(item.title, start);
          if (dialogIndex === -1) continue;
          // Ensure the key is sent only after the selector is on screen.
          await sleep(150);
          dialogs.push({ title: item.title, decision: item.decision, at: output.length });
          transport.write(item.decision === 'accept' ? '\r' : '\x1b');
          handled.add(i);
        }
        if (marker && output.indexOf(marker, start) !== -1) return output.slice(start);
      }
      throw new Error(`Timed out waiting for ${marker || 'turn end'} after ${promptText}.\nHandled dialogs: ${JSON.stringify(handled ? [...handled] : [])}\nTail:\n${output.slice(-2500)}`);
    }

    // 1. Deny screen access: no capture/input, refusal reaches the model, changes stay untouched.
    await runTurn('fixture computer observe', {
      expectedDialogs: [{ title: 'Allow Linux screen access?', decision: 'deny' }],
      marker: 'Fixture Alpha window not observed.',
    });
    assert.equal(fixture.changes().some(item => item.event !== 'ready'), false);

    // 2. Fresh turn asks again; allow; real AX marker arrives.
    const observed = await runTurn('fixture computer observe', {
      expectedDialogs: [{ title: 'Allow Linux screen access?', decision: 'accept' }],
      marker: 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present',
    });
    assert.match(observed, /markers-present/);

    // 3. Observe consent then deny control: no write reaches the fixture.
    const deniedControl = await runTurn('fixture computer set value', {
      expectedDialogs: [
        { title: 'Allow Linux screen access?', decision: 'accept' },
        { title: 'Allow Linux computer control?', decision: 'deny' },
      ],
      marker: 'COMPUTER-TOOL-DONE',
    });
    assert.match(deniedControl, /Computer control was declined|refused/i);
    assert.equal(fixture.changes().some(item => item.event !== 'ready'), false);

    // 4. A second owner holds the helper lock: the operation refuses and captures nothing.
    const runtimeDir = resume.env.XDG_RUNTIME_DIR;
    assert.ok(path.isAbsolute(runtimeDir || ''));
    const lockPath = path.join(runtimeDir, 'omp-desktop-computer-use.lock');
    fs.writeFileSync(lockPath, '', { mode: 0o600 });
    fs.chmodSync(lockPath, 0o600);
    lockHolder = spawn('/usr/bin/flock', ['-n', lockPath, '/usr/bin/sleep', '20'], { stdio: 'ignore', detached: true });
    await sleep(300);
    try {
      const busy = await runTurn('fixture computer set value', {
        expectedDialogs: [{ title: 'Allow Linux screen access?', decision: 'accept' }],
        marker: 'Fixture Alpha window not observed.',
      });
      assert.match(busy, /Another Linux Computer Use session is active|already active|in use|busy/i);
    } finally {
      try { process.kill(-lockHolder.pid, 'SIGKILL'); } catch { lockHolder.kill('SIGKILL'); }
      await sleep(300);
      lockHolder = undefined;
    }
    assert.equal(fixture.changes().some(item => item.event !== 'ready'), false);

    // 5. Fresh turn: both consents allow; only the Alpha entry changes.
    const allowedControl = await runTurn('fixture computer set value', {
      expectedDialogs: [
        { title: 'Allow Linux screen access?', decision: 'accept' },
        { title: 'Allow Linux computer control?', decision: 'accept' },
      ],
      marker: 'COMPUTER-TOOL-DONE',
    });
    assert.match(allowedControl, /AT-SPI editable text contents set and verified/);
    assert.deepEqual(fixture.changes().filter(item => item.event === 'changed'), [
      { event: 'changed', widget: 'Alpha entry', value: 'OMP-CU-42' },
    ]);

    // 6. Coordinate click through a fresh window screenshot plus keyboard input, with actual text effect.
    await runTurn('fixture computer coordinate type', {
      expectedDialogs: [
        { title: 'Allow Linux screen access?', decision: 'accept' },
        { title: 'Allow Linux computer control?', decision: 'accept' },
      ],
      marker: 'COMPUTER-TOOL-DONE',
    });
    const afterTyping = fixture.changes().filter(item => item.event === 'changed');
    assert.equal(afterTyping.some(item => item.widget === 'Alpha entry' && item.value.includes('TYPED-BY-CLICK')), true);
    assert.equal(afterTyping.some(item => item.widget === 'Beta entry'), false);

    // 7. Window move/resize through Openbox and verified listing.
    const moved = await runTurn('fixture computer move resize', {
      expectedDialogs: [
        { title: 'Allow Linux screen access?', decision: 'accept' },
        { title: 'Allow Linux computer control?', decision: 'accept' },
      ],
      marker: 'COMPUTER-MOVE-RESIZE:',
    });
    const boundsMatch = moved.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').match(/COMPUTER-MOVE-RESIZE:(-?\d+):(-?\d+):(\d+):(\d+)/);
    assert.ok(boundsMatch, 'final window bounds marker missing');
    assert.equal(Number(boundsMatch[3]), 420);
    assert.equal(Number(boundsMatch[4]), 240);
    assert.notEqual(Number(boundsMatch[1]), 41);

    // 8. Approved perform_action invokes the real matching button through AT-SPI.
    await runTurn('fixture computer perform action', {
      expectedDialogs: [
        { title: 'Allow Linux screen access?', decision: 'accept' },
        { title: 'Allow Linux computer control?', decision: 'accept' },
      ],
      marker: 'COMPUTER-TOOL-DONE',
    });
    assert.equal(fixture.changes().some(item => item.event === 'clicked' && item.widget === 'Alpha button'), true);
    assert.equal(fixture.changes().some(item => item.widget === 'Beta button'), false);

    const counts = dialogs.reduce((acc, item) => {
      acc[item.title] = (acc[item.title] || 0) + 1;
      return acc;
    }, {});
    assert.equal(counts['Allow Linux screen access?'], 8);
    assert.equal(counts['Allow Linux computer control?'], 5);

    // 9. OMP tool policy deny wins even though the plugin is linked and access would be allowed.
    await transport.close();
    transport = undefined;
    await sleep(400);
    const baselineChanges = fixture.changes();
    const configPath = path.join(resume.agent, 'config.yml');
    const baseConfig = fs.readFileSync(configPath, 'utf8');
    fs.writeFileSync(configPath, baseConfig + '\ntools:\n  approvalMode: yolo\n  approval:\n    computer_use_linux: deny\n');
    async function openSession({ args = profileArgs({ mode: 'named', name: 'qa' }), sessionEnv = env, waitMs = 5200 } = {}) {
      const sessionTransport = await createPtyTransport({
        executable: omp, cwd: resume.project('cu-cli'), args, env: sessionEnv, rows: 44, cols: 130,
      });
      let text = '';
      sessionTransport.stdout.on('data', chunk => { text += chunk.toString('utf8'); });
      sessionTransport.stderr.on('data', chunk => { text += chunk.toString('utf8'); });
      await sleep(waitMs);
      return {
        get text() { return text; },
        async prompt(value) { sessionTransport.write(value + ' '); await sleep(200); sessionTransport.write('\r'); },
        sendEnter() { sessionTransport.write('\r'); },
        async waitFor(fragment, timeout = 20000) {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (text.includes(fragment)) return;
            await sleep(150);
          }
          throw new Error(`Timed out waiting for ${fragment}. Tail:\n${text.slice(-2000)}`);
        },
        async close() { await sessionTransport.close(); },
      };
    }
    const policySession = await openSession();
    try {
      await policySession.prompt('fixture computer observe');
      await policySession.waitFor('Fixture Alpha window not observed.');
      assert.doesNotMatch(policySession.text, /Allow Linux screen access\?/);
      assert.match(policySession.text, /denied|policy/i);
      assert.deepEqual(fixture.changes(), baselineChanges);
    } finally { await policySession.close(); }
    await sleep(300);
    fs.writeFileSync(configPath, baseConfig + '\ntools:\n  approvalMode: yolo\n');

    // 10. --no-tools leaves the surface without the tool or any consent/capture.
    const noToolsSession = await openSession({ args: [...profileArgs({ mode: 'named', name: 'qa' }), '--no-tools'] });
    try {
      await noToolsSession.prompt('fixture computer observe');
      await noToolsSession.waitFor('Fixture tool not advertised: computer_use_linux');
      assert.doesNotMatch(noToolsSession.text, /Allow Linux screen access\?/);
      assert.deepEqual(fixture.changes(), baselineChanges);
    } finally { await noToolsSession.close(); }
    await sleep(300);

    // 11. Missing helper refuses after consent and captures/changes nothing.
    const missingSession = await openSession({ sessionEnv: { ...env, OMP_COMPUTER_USE_LINUX_BIN: path.join(resume.root, 'missing-helper') } });
    try {
      let accepted = false;
      const deadline = Date.now() + 20000;
      await missingSession.prompt('fixture computer observe');
      while (Date.now() < deadline) {
        if (!accepted && missingSession.text.includes('Allow Linux screen access?')) {
          await sleep(150);
          accepted = true;
          missingSession.sendEnter();
        }
        if (missingSession.text.includes('Fixture Alpha window not observed.')) break;
        await sleep(150);
      }
      assert.equal(accepted, true);
      await missingSession.waitFor('Fixture Alpha window not observed.');
      assert.match(missingSession.text, /not\s+found|helper.*unavailable|could not/i);
      assert.deepEqual(fixture.changes(), baselineChanges);
    } finally { await missingSession.close(); }
  } finally {
    try { if (lockHolder) process.kill(-lockHolder.pid, 'SIGKILL'); } catch { try { lockHolder?.kill('SIGKILL'); } catch {} }
    try { await transport?.close?.(); } catch {}
    try { await resume?.close(); } catch {}
    try { await fixture?.close(); } catch {}
  }
});
