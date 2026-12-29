'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');

const { createResumeFixture, OFF_BRANCH } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const {
  syntheticCodexToken,
  startLoopbackDotServer,
  makeFakeCodex,
  mcpPost,
} = require('../../test/helpers/dot-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;

// Use the visible disclosure, never dispatch a native reveal from a hidden detail pane.
async function expandChat(read, rowId) {
  const selector = JSON.stringify(`.assistant-chat-row[data-row-id="${rowId}"]`);
  await until(() => read(`(() => {
    const row = document.querySelector(${selector});
    const group = row?.closest('.assistant-workspace-group')?.querySelector('.assistant-workspace-toggle');
    if (!group || !group.checkVisibility()) return false;
    if (group.getAttribute('aria-expanded') === 'false') group.click();
    const button = row.querySelector('.assistant-chat-disclosure');
    if (!button?.checkVisibility()) return false;
    if (button.getAttribute('aria-expanded') === 'false') button.click();
    return row.querySelector('.assistant-chat-details')?.checkVisibility();
  })()`));
}

function startTestSite() {
  let submittedValue = '';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/submit' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        submittedValue = params.get('note') || '';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><title>Submitted</title></head><body><h1>Saved</h1>
          <form method="POST" action="/submit"><button id="manual" name="note" value="HUMAN_BROWSER_OK">Manual review</button></form>
        </body></html>`);
      });
      return;
    }
    if (url.pathname === '/manual' || url.pathname === '/manual-next') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Manual tab fixture</title><style>body{min-height:2400px}</style>
        <h1>${url.pathname === '/manual' ? 'Manual tab marker' : 'Navigation marker'}</h1>
        <form method="POST" action="/submit">
          <label>Note <input id="manual-note" name="note" value="PRIVATE_FORM_DRAFT"></label>
          <button id="manual-submit">Submit note</button>
        </form>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session_marker=dot-synth; Path=/' });
    res.end(`<!doctype html><html><head><title>Assistant Site Fixture</title></head><body>
      <h1>Test Site</h1>
      <form method="POST" action="/submit">
        <label for="note">Note</label>
        <input id="note" name="note" type="text" value="">
        <input id="secret" name="secret" type="password" value="TOP_SECRET_PW">
        <button type="submit">Send Form</button>
      </form>
    </body></html>`);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/?token=SHOULD_REDACT#frag`,
        origin: `http://127.0.0.1:${addr.port}`,
        submitted: () => submittedValue,
        close: () => new Promise(done => {
          server.close(done);
          server.closeAllConnections();
        }),
      });
    });
  });
}

test('AI Assistant end-to-end: Dot MCP orchestration, focus/draft preservation, two-way turns, Workspace tools, browser, audit, and CLI cross-client store',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 150000 }, async t => {
    const fixture = await createResumeFixture(omp, { reasoningModel: 'test-reasoning' });
    const dotServer = await startLoopbackDotServer({ dotName: 'DotE2E' });
    const testSite = await startTestSite();
    let display, window;
    let phase = 'preparing fixture';
    t.after(async () => {
      t.diagnostic(`Last phase: ${phase}`);
      try { await window?.close(); }
      finally {
        try { await display?.close(); }
        finally {
          await testSite.close();
          await dotServer.close();
          await fixture.close();
        }
      }
    });

    const agent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
    const baseConfig = fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8');
    fs.writeFileSync(path.join(agent, 'config.yml'), `${baseConfig}setupVersion: 3\n`);
    fs.writeFileSync(path.join(fixture.agent, 'config.yml'), `${baseConfig}setupVersion: 3\n`);
    fs.mkdirSync(path.join(fixture.env.HOME, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fixture.env.HOME, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: syntheticCodexToken(), account_id: 'acct-dot-ui-fixture' },
    }));

    const mcpInfoFile = path.join(fixture.root, 'mcp-info.json');
    const fakeCodex = makeFakeCodex(fixture.root, { mcpInfoFile });

    // Seed two projects (North git repo + South non-repo) with distinct markers.
    const north = fixture.project('north-app');
    const south = fixture.project('south-app');
    fs.writeFileSync(path.join(north, 'marker.txt'), 'NORTH-ASSISTANT-MARKER\n');
    fs.writeFileSync(path.join(south, 'marker.txt'), 'SOUTH-ASSISTANT-MARKER\n');
    execFileSync('git', ['init', '-q'], { cwd: north });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: north });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: north });
    execFileSync('git', ['add', 'marker.txt'], { cwd: north });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: north });
    fs.writeFileSync(path.join(north, 'marker.txt'), 'NORTH-ASSISTANT-MARKER\nUNSTAGED-LINE\n');

    const pictures = path.join(fixture.root, 'pictures');
    execFileSync('python3', ['-B', path.resolve(__dirname, '../../../scripts/make_file_fixture.py'), pictures]);
    const image = {
      type: 'image', mimeType: 'image/png',
      data: fs.readFileSync(path.join(pictures, 'North project/nested/tile.png'), 'base64'),
    };
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), '\nimages:\n  noAutoResize: true\n');
    const northSaved = await fixture.seedChat(north, { text: 'Seed North conversation', title: 'Shared title', branched: true, image });
    await fixture.seedChat(south, { text: 'Seed South conversation', title: 'Shared title' });
    const otherAgent = path.join(fixture.env.HOME, '.omp/profiles/control/agent');
    fs.mkdirSync(otherAgent, { recursive: true });
    for (const name of ['config.yml', 'models.yml']) fs.copyFileSync(path.join(fixture.agent, name), path.join(otherAgent, name));
    const control = await fixture.seedChat(south, { text: 'Control profile sentinel', title: 'Shared title', profileName: 'control' });
    const controlBytes = fs.readFileSync(control.file);

    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({
      ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
      OMP_PROFILE: 'qa',
      OMP_DESKTOP_CODEX_DOT_URL: dotServer.url,
      OMP_DESKTOP_CODEX_DOT_API_BASE_URL: dotServer.apiBase,
      OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: dotServer.registryBase,
      OMP_DESKTOP_CODEX_CLI: fakeCodex,
      OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
    }, {
      ...display,
      cwd: south,
      binary: process.env.OMP_DESKTOP_TEST_BINARY,
    });
    const read = source => window.evaluate(source);

    phase = 'waiting for initial writer';
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);

    // 1. Default off
    assert.equal(await read('document.getElementById("assistant-nav").hidden'), true);
    assert.equal(dotServer.dotHits(), 0);

    // 2. Enable via Settings -> Integrations -> AI Assistant
    await read('openSettings("ai-assistant")');
    await until(() => read('!!document.getElementById("settings-codex-dot-enable")'), 10000);
    await until(() => read('document.querySelector("[data-testid=ai-assistant-settings-card]").textContent.includes("Signed in (plus)")'), 15000);
    await read('document.getElementById("settings-codex-dot-enable").click()');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
    assert.equal(await read('document.getElementById("assistant-remember-checkbox").checked'), false);
    assert.equal(await read('document.getElementById("assistant-grant-btn").disabled'), true);
    assert.equal(dotServer.dotHits(), 0);

    phase = 'connecting disposable executor from Settings';
    await until(() => read('!document.getElementById("codex-dot-pc-start").disabled'), 15000);
    await read('document.getElementById("codex-dot-pc-start").click()');
    await display.button(window.pid, 'Connect this PC to Dot\\?', 'Connect this PC');
    await until(() => fs.existsSync(mcpInfoFile), 15000);
    await until(() => read('!document.getElementById("assistant-grant-btn").disabled'), 15000);

    const mcpInfo = JSON.parse(fs.readFileSync(mcpInfoFile, 'utf8'));
    assert.match(mcpInfo.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.ok(mcpInfo.token.length >= 32);

    // Cancel Allow OMP access once -> stays Off
    await read('document.getElementById("assistant-grant-btn").click()');
    await display.button(window.pid, 'Allow OMP access\\?', 'Cancel');
    await until(() => read('document.getElementById("assistant-access-status").textContent === "Off"'), 10000);

    phase = 'approving separate session grant';
    // Approve Allow OMP access (session mode)
    await read('document.getElementById("assistant-grant-btn").click()');
    await display.button(window.pid, 'Allow OMP access\\?', 'Allow OMP access');
    await until(() => read('document.getElementById("assistant-access-status").textContent.includes("Allowed")'), 10000);

    await read('closeFullSettings()');
    assert.equal(await read('document.getElementById("assistant-nav").hidden'), false);
    assert.equal(await read('document.getElementById("assistant-nav-label").textContent'), 'AI Assistant');
    assert.equal(await read('!document.body.classList.contains("assistant-active")'), true);
    await read('(() => { const p = document.getElementById("prompt-text"); p.focus(); p.value = "HUMAN UNSENT DRAFT 99"; p.dispatchEvent(new Event("input", { bubbles: true })); })()');

    // 4. Drive real authenticated HTTP MCP session as Dot!
    const init = await mcpPost(mcpInfo.url, mcpInfo.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.status, 200);
    const sid = init.headers.get('mcp-session-id');
    assert.ok(sid);

    const callTool = async (id, name, args) => {
      phase = `${name}${args.action ? ` ${args.action}` : ''}`;
      const res = await mcpPost(mcpInfo.url, mcpInfo.token, {
        jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
      }, sid);
      assert.equal(res.status, 200);
      return {
        isError: Boolean(res.json.result.isError),
        data: JSON.parse(res.json.result.content[0].text),
        content: res.json.result.content,
      };
    };

    const listRes = await mcpPost(mcpInfo.url, mcpInfo.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sid);
    assert.ok(listRes.json.result.tools.some(t => t.name === 'omp_send'));

    // Read-only projects, chats, history (no writers started, no journal mutations)
    const beforeBytes = fs.readFileSync(northSaved.file);
    const projects = await callTool(3, 'omp_projects', {});
    assert.equal(projects.isError, false);
    const northProj = projects.data.projects.find(p => p.label.includes('north-app'));
    assert.ok(northProj);

    const chats = await callTool(4, 'omp_chats', { projectId: northProj.projectId });
    assert.equal(chats.isError, false);
    assert.ok(chats.data.chats.length >= 1);
    const northChat = chats.data.chats[0];

    const hist = await callTool(5, 'omp_history', { chatId: northChat.chatId });
    assert.equal(hist.isError, false);
    assert.ok(hist.data.messages.some(m => m.text.includes('Seed North conversation') && m.attachmentCount === 1));
    assert.ok(!hist.data.messages.some(m => m.text.includes(OFF_BRANCH) || m.text.includes('Control profile sentinel')));
    assert.deepEqual(fs.readFileSync(northSaved.file), beforeBytes);

    // Open & send round trip on North in background while human draft stays untouched!
    const sent = await callTool(6, 'omp_send', { chatId: northChat.chatId, text: 'desktop round trip', requestKey: 'rk-north-1' });
    assert.equal(sent.isError, false, sent.content[0].text);
    assert.ok(sent.data.turnId);

    let waited = await callTool(7, 'omp_wait', { chatId: northChat.chatId, turnId: sent.data.turnId, timeoutMs: 25000 });
    assert.equal(waited.isError, false);
    assert.equal(waited.data.status, 'completed');
    assert.match(waited.data.reply, /DESKTOP-ROUND-TRIP-REPLY/);

    const followUp = await callTool(24, 'omp_send', {
      chatId: northChat.chatId, text: `Follow-up after seeing ${waited.data.reply}`, requestKey: 'rk-north-follow-up',
    });
    assert.equal(followUp.isError, false, followUp.content[0].text);
    const followUpReply = await callTool(25, 'omp_wait', {
      chatId: northChat.chatId, turnId: followUp.data.turnId, timeoutMs: 25000,
    });
    assert.equal(followUpReply.data.status, 'completed');
    assert.ok(followUpReply.data.reply?.length);

    // Independently create a new unfiled chat in North: listed once before send, marked Unsaved, then saved after first prompt!
    const created = await callTool(8, 'omp_create', { projectId: northProj.projectId, requestKey: 'rk-create-north' });
    assert.equal(created.isError, false, created.content[0].text);
    assert.equal(created.data.saved, false);
    const chatsBeforeSend = await callTool(81, 'omp_chats', { projectId: northProj.projectId });
    assert.equal(chatsBeforeSend.isError, false);
    assert.equal(chatsBeforeSend.data.chats.filter(c => c.chatId === created.data.chatId).length, 1);
    const snapBeforeSend = await read('window.ompDesktop.assistantSnapshot()');
    assert.ok(snapBeforeSend.rows.some(r => r.saved === false), 'Expected an Unsaved managed row before first prompt');

    const sentNew = await callTool(9, 'omp_send', { chatId: created.data.chatId, text: 'new desktop chat', requestKey: 'rk-new-1' });
    assert.equal(sentNew.isError, false);
    const waitedNew = await callTool(10, 'omp_wait', { chatId: created.data.chatId, turnId: sentNew.data.turnId, timeoutMs: 25000 });
    assert.equal(waitedNew.data.status, 'completed');
    assert.match(waitedNew.data.reply, /NEW-DESKTOP-CHAT-REPLY/);
    const chatsAfterSend = await callTool(101, 'omp_chats', { projectId: northProj.projectId });
    assert.equal(chatsAfterSend.isError, false);
    assert.equal(chatsAfterSend.data.chats.filter(c => c.chatId === created.data.chatId).length, 1);
    await until(() => read('window.ompDesktop.assistantSnapshot().then(s => s.rows.every(r => r.saved === true))'), 10000);

    // Workspace tools on North: Files (marker + .git refusal), Git (unstaged diff), Changes (empty list valid), Llama (status)
    const filesRes = await callTool(11, 'omp_files', { chatId: northChat.chatId, action: 'preview', relative: 'marker.txt' });
    assert.equal(filesRes.isError, false);
    assert.match(filesRes.data.content, /NORTH-ASSISTANT-MARKER/);

    const dotGitRes = await callTool(12, 'omp_files', { chatId: northChat.chatId, action: 'preview', relative: '.git/HEAD' });
    assert.equal(dotGitRes.isError, true);

    const gitRes = await callTool(13, 'omp_git', { chatId: northChat.chatId });
    assert.equal(gitRes.isError, false);
    assert.equal(gitRes.data.status, 'ready');

    const changesRes = await callTool(14, 'omp_changes', { chatId: northChat.chatId });
    assert.equal(changesRes.isError, false);
    assert.ok(Array.isArray(changesRes.data.changes));

    const llamaRes = await callTool(15, 'omp_llama', { chatId: northChat.chatId, action: 'status' });
    assert.equal(llamaRes.isError, false);

    // Background isolated Browser guest on local test site: navigate, type, submit, screenshot, redact query/password!
    const navRes = await callTool(16, 'omp_browser', { chatId: northChat.chatId, source: 'guest', action: 'navigate', url: testSite.url, requestKey: 'rk-br-1' });
    assert.equal(navRes.isError, false, navRes.content[0].text);
    assert.doesNotMatch(navRes.data.url || '', /SHOULD_REDACT/);
    assert.doesNotMatch(navRes.data.ariaTree || '', /TOP_SECRET_PW/);

    const typeRes = await callTool(17, 'omp_browser', {
      chatId: northChat.chatId, source: 'guest', action: 'type', selector: '#note', text: 'DOT_BROWSER_OK', submit: true, requestKey: 'rk-br-2',
    });
    assert.equal(typeRes.isError, false);
    await until(() => testSite.submitted() === 'DOT_BROWSER_OK', 10000);

    const shotRes = await callTool(18, 'omp_browser', { chatId: northChat.chatId, source: 'guest', action: 'screenshot', reason: 'Verify form submission' });
    assert.equal(shotRes.isError, false);
    assert.ok(shotRes.content.some(c => c.type === 'image' && c.mimeType === 'image/png'));

    const targets = async () => (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json();
    const browserTarget = await until(async () => (await targets()).find(target => target.url === testSite.origin + '/submit'));

    // Audit War Room: opens in hidden restricted guest, NEVER returns bearer URL or port!
    const auditOpen = await callTool(20, 'omp_audit', { chatId: northChat.chatId, action: 'open', requestKey: 'rk-aud-1' });
    assert.equal(auditOpen.isError, false);
    assert.equal(auditOpen.data.running, true);
    assert.equal(auditOpen.data.loaded, true);
    assert.equal(auditOpen.data.url, undefined);
    assert.equal(auditOpen.data.port, undefined);
    assert.doesNotMatch(auditOpen.content[0].text, /token=/i);
    assert.equal((await callTool(26, 'omp_audit', { chatId: northChat.chatId, action: 'status' })).data.loaded, true);

    // Background turns did not move focus or touch the user's draft.
    assert.equal(await read('document.getElementById("prompt-text").value'), 'HUMAN UNSENT DRAFT 99');
    assert.equal(await read('document.activeElement.id'), 'prompt-text');
    assert.equal(await read('!document.body.classList.contains("assistant-active")'), true);

    phase = 'observing assistant owners in Sessions → Active';
    await read('document.getElementById("active-chats-filter").click()');
    await until(() => read(`Array.from(document.querySelectorAll('#sessions .session-assistant-badge'))
      .filter(badge => badge.checkVisibility() && badge.textContent === 'Dot').length === 2`));
    await read('document.getElementById("active-chats-filter").click()');

    // Verify both rows also appear in the Assistant rail.
    await read('document.getElementById("assistant-nav").click()');
    await until(() => read('document.querySelectorAll("#assistant-chat-list .assistant-chat-row").length >= 2'), 15000);

    phase = 'checking the Workspaces dashboard against real managed owners';
    const snapshotRows = (await read('window.ompDesktop.assistantSnapshot()')).rows;
    assert.equal(snapshotRows.length, 2);
    const keys = new Set(snapshotRows.map(r => r.workspaceKey));
    assert.equal(keys.size, 1, 'Two North chats share their verified directory, irrespective of presentation labels');
    const [northWorkspace] = keys;
    assert.ok(typeof northWorkspace === 'string' && northWorkspace.length > 0 && !northWorkspace.includes('/'));
    const group = '.assistant-workspace-group', toggleGroup = group + ' .assistant-workspace-toggle';
    const groupedNorth = await read(`[...document.querySelectorAll('.assistant-workspace-group')].map(g => ({
      key: g.dataset.workspaceKey,
      children: [...g.querySelectorAll('.assistant-chat-row')].map(r => r.dataset.rowId).sort(),
      summary: g.querySelector('.assistant-workspace-meta').textContent,
    }))`);
    assert.equal(groupedNorth.length, 1);
    assert.ok(groupedNorth[0].key && !groupedNorth[0].key.includes('/'), 'The DOM does not expose an absolute cwd');
    assert.match(groupedNorth[0].summary, /2 chats/i);
    assert.deepEqual(groupedNorth[0].children, snapshotRows.map(r => r.id).sort());
    assert.equal(await read("document.querySelector('#assistant-workspace-heading').textContent"), 'Workspace index');
    assert.equal(dotServer.dotHits(), 0, 'The native index does not load the embedded site by itself');
    await read('document.querySelector("#codex-dot-chat-toggle").click()');
    const dotTargets = async () => (await targets()).filter(t => t.url.split(/[?#]/)[0] === dotServer.url);
    const dotGuest = await until(async () => (await dotTargets())[0], 10000);
    const dotRequests = dotServer.dotHits();
    assert.ok(dotRequests > 0);
    const passiveCalls = fixture.server.completionCalls;
    phase = 'checking wide and narrow Assistant layouts';
    const evidenceDir = process.env.OMP_DESKTOP_QA_IMAGES;
    const layout = () => read(`(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      const shell = document.querySelector('#assistant-view');
      return {
        viewport: innerWidth, narrow: shell.classList.contains('is-narrow'),
        shell: rect('#assistant-view'), rail: rect('#assistant-rail'), provider: rect('#codex-dot-view'),
      };
    })()`);
    const pressEnter = async () => {
      for (const type of ['keyDown', 'keyUp']) {
        await window.cdp.send('Input.dispatchKeyEvent', {
          type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(type === 'keyDown' && { text: '\r' }),
        });
      }
    };
    try {
      for (const width of [1566, 1366, 1024, 800, 480]) {
        await window.cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
        const narrow = width <= 800;
        const current = await until(async () => {
          const m = await layout();
          return m.viewport === width && m.narrow === narrow && m;
        });
        if (narrow) {
          assert.equal(await read('document.querySelector("#assistant-rail").hidden'), true);
          await read('document.querySelector("#assistant-rail-toggle").focus()');
          await pressEnter();
          await until(() => read('!document.querySelector("#assistant-rail").hidden'));
          const openedNarrow = await layout();
          assert.ok(openedNarrow.rail.bottom <= openedNarrow.provider.top + 1, 'Inline OMP chats rail overlaps the provider');
        } else {
          assert.equal(await read('document.querySelector("#assistant-rail").hidden'), false);
          assert.ok(current.rail.width >= 310 && current.rail.width <= 571, `Unexpected dashboard width ${current.rail.width}`);
          assert.ok(current.provider.width >= current.rail.width, 'Assistant remains the primary surface');
          if (width === 1566) assert.ok(current.rail.width > 380, 'Dashboard makes use of the wider layout');
          assert.ok(current.provider.right <= current.rail.left + 1, 'OMP chats rail overlaps the provider');
        }
        assert.equal(await read(`(() => {
          const list = document.querySelector('#assistant-chat-list');
          return list.scrollWidth <= list.clientWidth + 1 &&
            document.querySelector('.assistant-workspace-toggle')?.checkVisibility();
        })()`), true, 'Workspace list is visible and has no horizontal overflow');
        // Verify no grant controls are rendered inside the rail
        assert.equal(await read('document.querySelector("#assistant-rail #assistant-grant-btn")'), null);
        if (evidenceDir) {
          const shot = await window.cdp.send('Page.captureScreenshot', { format: 'png' });
          fs.writeFileSync(path.join(evidenceDir, `assistant-${width}.png`), Buffer.from(shot.data, 'base64'));
        }
        if (narrow) {
          await read('document.querySelector("#assistant-rail-toggle").focus()');
          await pressEnter();
          await until(() => read('document.querySelector("#assistant-rail").hidden'));
        } else {
          await read('document.querySelector("#assistant-rail-toggle").focus()');
          await pressEnter();
          await until(() => read('document.querySelector("#assistant-rail").hidden'));
          const collapsedWide = await layout();
          assert.ok(collapsedWide.provider.width > current.provider.width + 200, 'Collapsing wide rail recovers provider width');
          await pressEnter();
          await until(() => read('!document.querySelector("#assistant-rail").hidden'));
        }
      }
    } finally {
      await window.cdp.send('Emulation.clearDeviceMetricsOverride');
    }

    phase = 'keyboard disclosure, search, filters and native guest identity';
    const search = value => read(`(() => { const i = document.getElementById('assistant-rail-search');
      i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    // Device metrics reset asynchronously; wait for the real-width rail to be
    // visible again before sending a keyboard event to its actual group button.
    await until(() => read(`document.querySelector(${JSON.stringify(toggleGroup)})?.checkVisibility() &&
      document.querySelector(${JSON.stringify(toggleGroup)})?.ariaExpanded === 'true'`));
    // Collapsing a workspace is local navigation: preserve renderer focus and show matches temporarily.
    await read(`document.querySelector(${JSON.stringify(toggleGroup)}).focus()`);
    await pressEnter();
    await until(() => read(`document.querySelector('.assistant-workspace-toggle')?.ariaExpanded === 'false' &&
      !document.querySelector('.assistant-chat-disclosure')?.checkVisibility()`));
    assert.equal(await read("document.activeElement.matches('.assistant-workspace-toggle')"), true);
    await search('Shared');
    await until(() => read("document.querySelector('.assistant-chat-disclosure')?.checkVisibility()"));
    assert.equal(await read("document.querySelectorAll('.assistant-chat-row').length"), 1);
    await search('');
    await until(() => read("document.querySelector('.assistant-workspace-toggle')?.ariaExpanded === 'false'"));
    await read(`document.querySelector(${JSON.stringify(toggleGroup)}).click()`);
    // Counters/filter state, stable disclosures and timestamps are derived from the same owner rows.
    await read('document.querySelector(\'.assistant-dashboard-filter[data-filter="waiting"]\').click()');
    const waiting = await read(`(() => {
      const f = document.querySelector('.assistant-dashboard-filter[data-filter="waiting"]');
      const cards = [...document.querySelectorAll('.assistant-chat-row')];
      return { pressed: f.getAttribute('aria-pressed'), count: +f.querySelector('b').textContent,
        states: cards.map(e => e.dataset.state) };
    })()`);
    assert.equal(waiting.pressed, 'true');
    assert.equal(waiting.count, waiting.states.length);
    assert.ok(waiting.states.every(s => s === 'waiting'));
    await read("document.querySelector('.assistant-dashboard-filter[data-filter=closed]').click()");
    const closed = await read(`({
      pressed: document.querySelector('[data-filter=closed]').ariaPressed,
      states: Array.from(document.querySelectorAll('.assistant-chat-row'), r => r.dataset.state),
      count: Number(document.querySelector('[data-filter=closed] b').textContent),
    })`);
    assert.equal(closed.pressed, 'true');
    assert.equal(closed.count, closed.states.length);
    assert.ok(closed.count >= 1, 'There are completed turns on the retained fixture writers');
    assert.ok(closed.states.every(s => ['completed', 'cancelled', 'failed', 'error'].includes(s)));
    await read('document.querySelector(\'.assistant-dashboard-filter[data-filter="all"]\').click()');
    const firstRow = await read("document.querySelector('.assistant-chat-row').dataset.rowId");
    await expandChat(read, firstRow);
    const activity = await read(`(() => {
      const r = document.querySelector('.assistant-chat-row');
      r.querySelector('.assistant-timeline').open = true;
      return { stamp: r.querySelector('time').dateTime, events: [...r.querySelectorAll('.assistant-timeline-list li')].map(e => e.textContent) };
    })()`);
    assert.ok(Number.isFinite(Date.parse(activity.stamp)));
    assert.ok(activity.events.length >= 1 && activity.events.length <= 6);
    assert.doesNotMatch(activity.events.join(' '), /PRIVATE|SHOULD_REDACT|http:|DESKTOP-ROUND-TRIP-REPLY/);
    // Test search filtering in the rail by partial title, partial project, and no-match clearing
    await read('(() => { const i = document.getElementById("assistant-rail-search"); i.value = "Shared"; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await until(() => read('document.querySelectorAll("#assistant-chat-list .assistant-chat-row").length === 1 && document.getElementById("assistant-rail-count").textContent === "1 of 2 chats"'), 5000);
    await read('(() => { const i = document.getElementById("assistant-rail-search"); i.value = "app"; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await until(() => read('document.querySelectorAll("#assistant-chat-list .assistant-chat-row").length === 2 && document.getElementById("assistant-rail-count").textContent === "2 of 2 chats"'), 5000);
    await read('(() => { const i = document.getElementById("assistant-rail-search"); i.value = "zzznomatch999"; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await until(() => read('document.querySelectorAll("#assistant-chat-list .assistant-chat-row").length === 0 && document.getElementById("assistant-empty").textContent.includes("No chats match")'), 5000);
    await read('(() => { const i = document.getElementById("assistant-rail-search"); i.value = ""; i.dispatchEvent(new Event("input", { bubbles: true })); })()');
    await until(() => read('document.querySelectorAll("#assistant-chat-list .assistant-chat-row").length >= 2'), 5000);

    assert.equal(fixture.server.completionCalls, passiveCalls, 'Dashboard browsing must not send a prompt');
    assert.equal(dotServer.dotHits(), dotRequests, 'Dashboard interactions must not reload Dot');
    assert.deepEqual((await dotTargets()).map(t => t.id), [dotGuest.id], 'Keep the same embedded Dot guest');
    await read('document.querySelector("#codex-dot-chat-toggle").click()');
    await until(async () => (await dotTargets()).length === 0);
    // Release created background view & revoke OMP access cleanly
    const rel = await callTool(22, 'omp_release', { chatId: created.data.chatId, requestKey: 'rk-rel-1' });
    assert.equal(rel.isError, false);
    assert.equal(rel.data.status, 'released');

    // Reveal the same embedded target without reloading it, then use real input in its manual view.
    phase = 'revealing existing browser and Audit guests';
    const row = (await read('window.ompDesktop.assistantSnapshot()')).rows.find(r => r.auditOpen && r.browserOpen);
    assert.ok(row);
    const reveal = request => `window.ompDesktop.assistantReveal(${JSON.stringify({ id: row.id, revision: row.revision, ...request })})`;
    assert.equal((await read(reveal({ surface: 'browser' }))).status, 'revealed');
    const browserGuest = await connect(browserTarget.webSocketDebuggerUrl);
    t.after(() => browserGuest.close());
    const guestCandidates = await targets();
    assert.equal(guestCandidates.filter(target => target.url.startsWith(testSite.origin)).length, 1);
    const workspaces = (await targets()).filter(target => target.url.endsWith('/desktop/features/workspace/renderer/index.html'));
    let revealed;
    await until(async () => {
      for (const target of workspaces) {
        const session = await connect(target.webSocketDebuggerUrl);
        const { result } = await session.send('Runtime.evaluate', { expression: 'document.querySelector("#assistant-resource-dialog").open', returnByValue: true });
        if (result.value) { revealed = session; return true; }
        session.close();
      }
      return false;
    });
    assert.ok(revealed);
    t.after(() => revealed.close());
    const readOwner = async expression => {
      const { result, exceptionDetails } = await revealed.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw Error(exceptionDetails.text);
      return result.value;
    };
    await until(() => readOwner('document.querySelector("#assistant-browser-frame").naturalWidth > 0')).catch(async error => {
      const state = await readOwner(`({ note: document.querySelector("#assistant-resource-status").textContent,
        slot: document.querySelector("#assistant-browser-slot").getBoundingClientRect().toJSON() })`);
      throw Error(`Browser guest did not paint: ${JSON.stringify(state)}`, { cause: error });
    });
    assert.equal((await callTool(27, 'omp_browser', { chatId: northChat.chatId, source: 'guest', action: 'snapshot' })).isError, true);
    const rectangle = await readOwner('document.querySelector("#assistant-browser-frame").getBoundingClientRect().toJSON()');
    const { result: point } = await browserGuest.send('Runtime.evaluate', { expression: `(() => {
      const b = document.querySelector('#manual').getBoundingClientRect();
      return { x: (b.left + b.width / 2) / innerWidth, y: (b.top + b.height / 2) / innerHeight };
    })()`, returnByValue: true });
    const x = rectangle.x + point.value.x * rectangle.width;
    const y = rectangle.y + point.value.y * rectangle.height;
    for (const type of ['mousePressed', 'mouseReleased']) {
      await revealed.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    }
    await until(() => testSite.submitted() === 'HUMAN_BROWSER_OK');
    await readOwner('document.querySelector("#assistant-resource-close").click()');
    const brClose = await callTool(19, 'omp_browser', { chatId: northChat.chatId, source: 'guest', action: 'close', requestKey: 'rk-br-3' });
    assert.equal(brClose.isError, false);
    const auditRow = (await readOwner('window.ompDesktop.assistantSnapshot()')).rows.find(r => r.id === row.id);
    assert.equal((await readOwner(reveal({ revision: auditRow.revision, surface: 'audit' }))).status, 'revealed');
    await until(() => readOwner('document.querySelector("#assistant-resource-dialog").open && document.querySelector("#assistant-resource-title").textContent.includes("Audit War Room")'));
    const auditClose = await callTool(21, 'omp_audit', { chatId: northChat.chatId, action: 'close', requestKey: 'rk-aud-2' });
    assert.equal(auditClose.isError, false);
    await readOwner('document.querySelector("#assistant-resource-close").click()');

    phase = 'using the embedded Browser tab directly with the existing OMP grant';
    const manualUrl = `${testSite.origin}/manual`;
    await readOwner(`if (document.querySelector('#toggle-workspace').ariaExpanded === 'false') {
      document.querySelector('#toggle-workspace').click();
    }
    workspacePanels.openBrowser()`);
    await until(() => readOwner(`document.querySelector('#workspace-browser-url').checkVisibility() &&
      !document.querySelector('#workspace-browser-url').disabled`)).catch(async error => {
      const state = await readOwner(`(async () => ({
        expanded: document.querySelector('#toggle-workspace').ariaExpanded,
        rail: document.querySelector('#workspace-rail').checkVisibility(),
        hidden: document.querySelector('#browser-panel').hidden,
        disabled: document.querySelector('#workspace-browser-url').disabled,
        selection: document.querySelector('#connection-status')?.textContent,
        active: document.body.className,
        workspaceScope,
        tabState: await window.ompDesktop.workspaceTabState(workspaceScope && 'handle' in workspaceScope ? { handle: workspaceScope.handle } : {}),
      }))()`);
      throw Error(`Manual Browser tab did not open: ${JSON.stringify(state)}`, { cause: error });
    });
    await readOwner(`document.querySelector('#workspace-browser-url').value = ${JSON.stringify(manualUrl)};
      document.querySelector('#workspace-browser-form').requestSubmit()`);
    const manualTarget = await until(async () => (await targets()).find(target => target.url === manualUrl));
    const manualCdp = await connect(manualTarget.webSocketDebuggerUrl);
    t.after(() => manualCdp.close());
    await until(async () => (await manualCdp.send('Runtime.evaluate', {
      expression: 'document.readyState === "complete"', returnByValue: true,
    })).result.value && await readOwner(`document.querySelector('#workspace-browser-slot').checkVisibility() &&
      document.querySelector('#workspace-browser-progress').hidden`));
    // Omitted source defaults to manual (the chat's embedded Browser tab) with no extra acceptance dialog.
    const manual = (id, args) => callTool(id, 'omp_browser', { chatId: northChat.chatId, ...args });

    // Guest-only actions are rejected on default/manual source.
    assert.equal((await manual(28, { action: 'screenshot' })).isError, true);
    assert.equal((await manual(281, { action: 'close', requestKey: 'manual-close-denied' })).isError, true);
    assert.equal((await manual(282, { action: 'navigate', url: 'http://user:pass@127.0.0.1/bad', requestKey: 'manual-cred-denied' })).isError, true);

    const page = await manual(29, { action: 'snapshot' });
    assert.equal(page.isError, false, page.content[0].text);
    assert.equal(page.data.source, 'manual');
    assert.match(page.data.ariaTree, /Manual tab marker/);
    assert.doesNotMatch(page.content[0].text, /PRIVATE_FORM_DRAFT/);

    const typed = await manual(30, { action: 'type', selector: '#manual-note', text: 'DOT_MANUAL_OK', requestKey: 'manual-type' });
    assert.equal(typed.data.status, 'accepted', typed.content[0].text);
    // Red Dot badge is active during/right after Dot action.
    assert.equal(await readOwner('document.querySelector("#workspace-browser-agent-badge").dataset.driver'), 'dot');
    const clicked = await manual(31, { action: 'click', selector: '#manual-submit', requestKey: 'manual-click' });
    assert.equal(clicked.data.status, 'accepted', clicked.content[0].text);
    await until(async () => testSite.submitted() === 'DOT_MANUAL_OK' && (await manualCdp.send('Runtime.evaluate', {
      expression: 'document.readyState === "complete" && document.querySelector("h1")?.textContent === "Saved"', returnByValue: true,
    })).result.value);
    const destination = `${testSite.origin}/manual-next`;
    const navigated = await manual(32, { action: 'navigate', url: destination, requestKey: 'manual-navigate' });
    assert.equal(navigated.data.status, 'accepted', navigated.content[0].text);
    await until(async () => (await targets()).some(target => target.id === manualTarget.id && target.url === destination));
    // Cross-origin navigation works without a separate site-consent prompt on the same guest ID.
    const crossSite = destination.replace('127.0.0.1', 'localhost');
    const crossNav = await manual(33, { action: 'navigate', url: crossSite, requestKey: 'manual-cross-site' });
    assert.equal(crossNav.data.status, 'accepted', crossNav.content[0].text);
    await until(async () => (await targets()).some(target => target.id === manualTarget.id && target.url === crossSite));

    // Verify embedded-browser surface is listed in snapshot and opens the owner's embedded Browser tab (not guest dialog)
    await readOwner('document.querySelector("#assistant-nav").click()');
    await until(() => readOwner('window.ompDesktop.assistantSnapshot().then(s => s.rows.some(r => r.embeddedBrowserOpen === true))'), 10000);
    const ebRow = (await readOwner('window.ompDesktop.assistantSnapshot()')).rows.find(r => r.embeddedBrowserOpen === true);
    assert.ok(ebRow);
    await expandChat(readOwner, ebRow.id);
    await until(() => readOwner(`document.querySelector('.assistant-chat-row[data-row-id="${ebRow.id}"] .assistant-chat-actions [data-action-key="embedded-browser"]')?.checkVisibility()`));
    await readOwner(`document.querySelector('.assistant-chat-row[data-row-id="${ebRow.id}"] .assistant-chat-actions [data-action-key="embedded-browser"]').click()`);
    // A previously visible panel may still be laid out behind Dot. Wait for the actual reveal,
    // including its asynchronous activation, before treating the next human click as independent.
    await until(() => readOwner(`!document.body.classList.contains('assistant-active') &&
      document.querySelector('#toggle-workspace').ariaExpanded === 'true' && document.querySelector('#workspace-browser-slot').checkVisibility() &&
      !document.querySelector('#assistant-resource-dialog').open &&
      !document.querySelector('.assistant-chat-row[data-row-id="${ebRow.id}"] [data-action-key="embedded-browser"]')?.disabled`), 10000);

    // Ordinary Open chat must reopen a collapsed Workspace on the same page, not create a new guest.
    await readOwner('if (document.querySelector("#toggle-workspace").ariaExpanded === "true") document.querySelector("#toggle-workspace").click()');
    await until(() => readOwner('document.querySelector("#toggle-workspace").ariaExpanded === "false"'));
    await readOwner('document.querySelector("#assistant-nav").click()');
    await expandChat(readOwner, ebRow.id);
    await until(() => readOwner(`document.querySelector('.assistant-chat-row[data-row-id="${ebRow.id}"] .assistant-chat-title-btn')?.checkVisibility()`));
    await readOwner(`document.querySelector('.assistant-chat-row[data-row-id="${ebRow.id}"] .assistant-chat-title-btn').click()`);
    await until(() => readOwner('!document.body.classList.contains("assistant-active") && document.querySelector("#workspace-browser-slot").checkVisibility()'));
    const samePage = (await targets()).filter(t => t.url === crossSite);
    assert.deepEqual(samePage.map(t => t.id), [manualTarget.id], 'Ordinary Open chat must show the same page, not a replacement guest');

    // Simulate the human selecting a new chat while Dot's OMP writer is idle
    // but its live shared Browser is still present. Ordinary renderer routing
    // would ask to close an idle writer (retain:false); native ownership must
    // protect exactly this active Dot browser session.
    phase = 'retaining the active Dot browser writer when navigating away';
    const beforeRetain = (await targets()).filter(t => t.url.endsWith('/desktop/features/workspace/renderer/index.html')).map(t => t.id);
    assert.equal((await readOwner('window.ompDesktop.routeChat({newChat:true,retain:false})')).status, 'activated');
    const newWorkspace = await until(async () => (await targets()).find(t =>
      t.url.endsWith('/desktop/features/workspace/renderer/index.html') && !beforeRetain.includes(t.id)));
    const retainedPage = await manual(200, { action: 'snapshot' });
    assert.equal(retainedPage.isError, false, retainedPage.content[0].text);
    assert.deepEqual((await targets()).filter(t => t.url === crossSite).map(t => t.id), [manualTarget.id]);
    // Return without sending a message or materializing the new workspace.
    const newCdp = await connect(newWorkspace.webSocketDebuggerUrl);
    t.after(() => newCdp.close());
    const back = await newCdp.send('Runtime.evaluate', { expression: 'window.ompDesktop.returnWorkspace()', awaitPromise: true, returnByValue: true });
    assert.equal(back.result.value.status, 'activated');
    await until(() => readOwner('document.querySelector("#workspace-browser-slot").checkVisibility()'));

    // Unsaved → materialized: a background browser belongs to its chat, not to the temporary path.
    phase = 'preserving a provisional chat browser at first journal materialization';
    await readOwner('void window.ompDesktop.setBrowserSkillEnabled(true)');
    await display.button(window.pid, 'Enable Browser Use skill', 'Enable Browser Use');
    await until(async () => (await readOwner('window.ompDesktop.browserSkillStatus()')).enabled);
    const southProject = projects.data.projects.find(p => p.label.includes('south-app'));
    assert.ok(southProject);
    const provisional = await callTool(201, 'omp_create', { projectId: southProject.projectId, requestKey: 'rk-provisional-browser-chat' });
    assert.equal(provisional.isError, false, provisional.content[0].text);
    assert.equal(provisional.data.saved, false);
    const pid = provisional.data.chatId;
    const pres = () => readOwner('window.ompDesktop.assistantSnapshot()');
    const pendingRow = (await pres()).rows.find(r => !r.saved);
    assert.ok(pendingRow);
    const initialPage = testSite.origin + '/manual?case=provisional';
    const firstNav = await callTool(202, 'omp_browser', { chatId: pid, action: 'navigate', url: initialPage, requestKey: 'rk-provisional-page' });
    assert.equal(firstNav.isError, false, firstNav.content[0].text);
    const initialTarget = await until(async () => (await targets()).find(t => t.url === initialPage));
    const initialRow = await until(async () => (await pres()).rows.find(r => r.id === pendingRow.id && r.embeddedBrowserOpen && !r.saved));
    const materialize = await callTool(203, 'omp_send', { chatId: pid, text: 'new desktop chat', requestKey: 'rk-provisional-first-message' });
    assert.equal(materialize.isError, false, materialize.content[0].text);
    const settled = await callTool(204, 'omp_wait', { chatId: pid, turnId: materialize.data.turnId, timeoutMs: 25000 });
    assert.equal(settled.data.status, 'completed');
    const savedBrowser = await until(async () => (await pres()).rows.find(r => r.id === initialRow.id && r.saved && r.embeddedBrowserOpen));
    assert.ok(savedBrowser);
    phase = 'checking native model discovery and selection without a provider request';
    const commandCalls = fixture.server.completionCalls;
    const cmd = (seq, args) => callTool(seq, 'omp_commands', { chatId: pid, ...args });
    const catalog = await cmd(205, { action: 'list', query: 'model' });
    assert.equal(catalog.isError, false, catalog.content[0].text);
    assert.ok(catalog.data.items.some(i => i.name === 'model' && i.route === 'native'));
    const models = await cmd(206, { action: 'inspect', name: 'model', query: 'localfixture' });
    const offered = models.data.items?.find(i => i.provider === 'localfixture' && i.id === 'test-reasoning');
    assert.ok(offered, models.content[0].text);
    const sw = await cmd(207, { action: 'run', name: 'model', provider: offered.provider, id: offered.id, requestKey: 'rk-provisional-model' });
    assert.equal(sw.data.status, 'changed', sw.content[0].text);
    assert.equal(sw.data.current.id, offered.id);
    const nativeState = await cmd(208, { action: 'inspect', name: 'model' });
    assert.equal(nativeState.data.current.id, offered.id);
    assert.equal(fixture.server.completionCalls, commandCalls);
    // Exercise the user's sequence: Dot navigates while the chat is hidden, then
    // the native installed OMP agent takes over a read-only snapshot. This clears
    // Dot's presence badge but must not hide the Browser or resurrect New tab.
    phase = 'delegating background Browser snapshot to the OMP agent';
    const shared = await callTool(209, 'omp_send', { chatId: pid, text: 'fixture assistant browser snapshot', requestKey: 'rk-provisional-browser-snapshot' });
    assert.equal(shared.isError, false, shared.content[0].text);
    const sharedDone = await callTool(210, 'omp_wait', { chatId: pid, turnId: shared.data.turnId, timeoutMs: 25000 });
    assert.equal(sharedDone.data.status, 'completed');
    const receipt = fixture.server.toolReceipts.find(r => r.prompt === 'fixture assistant browser snapshot');
    assert.ok(receipt, JSON.stringify(sharedDone.data));
    assert.match(receipt.content, /Manual tab marker/);
    assert.doesNotMatch(receipt.content, /PRIVATE_FORM_DRAFT/);
    await until(async () => (await pres()).rows.some(r => r.id === initialRow.id && r.embeddedBrowserOpen && !r.dotBrowsing));
    const initialGuest = await connect(initialTarget.webSocketDebuggerUrl);
    t.after(() => initialGuest.close());
    const guestRead = async expression => (await initialGuest.send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    const draft = await guestRead(`document.querySelector('#manual-note').value = 'UNSENT_PRESERVED';
      window.scrollTo(0, 300); ({ value: document.querySelector('#manual-note').value, scroll: scrollY })`);
    assert.equal(draft.value, 'UNSENT_PRESERVED');
    assert.equal(draft.scroll, 300);
    await readOwner('document.querySelector("#assistant-nav").click()');
    // Both fixtures are named "app"; the dashboard must not merge them, or split the North
    // group when the other writer was released and its display label subsequently changed.
    phase = 'matching both UI groups to their actual workspace identities';
    assert.equal(path.basename(north), path.basename(south));
    assert.notEqual(northWorkspace, savedBrowser.workspaceKey);
    assert.equal(savedBrowser.workspaceKey, pendingRow.workspaceKey, 'First materialization preserves the group');
    const bindings = await until(async () => {
      const b = await readOwner(`[...document.querySelectorAll('.assistant-workspace-group')].map(g =>
        [g.dataset.workspaceKey, { title: g.querySelector('.assistant-workspace-name').textContent,
          rows: [...g.querySelectorAll('.assistant-chat-row')].map(r => r.dataset.rowId) }])`);
      return b.length === 2 && b;
    });
    const groupMap = new Map(bindings);
    assert.deepEqual(groupMap.get(groupedNorth[0].key), { title: 'app (north-app)', rows: [ebRow.id] },
      'Released chat is absent; retained chat is listed under a recognizable, disambiguated North label');
    assert.deepEqual(bindings.find(([key]) => key !== groupedNorth[0].key)?.[1],
      { title: 'app (south-app)', rows: [initialRow.id] });
    await expandChat(readOwner, initialRow.id);
    if (evidenceDir) {
      const shot = await revealed.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(evidenceDir, 'assistant-two-workspaces.png'), Buffer.from(shot.data, 'base64'));
      // Page.captureScreenshot cannot include separate Electron WebContentsViews. For the
      // opt-in evidence image capture this test's own Xvfb window, with a real loopback Dot guest.
      const xenv = { ...fixture.env, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY };
      const wid = execFileSync('xdotool', ['search', '--onlyvisible', '--all', '--pid', String(window.pid),
        '--name', '^OMP desktop$'], { env: xenv, encoding: 'utf8', timeout: 5000 }).trim();
      assert.match(wid, /^\d+$/);
      execFileSync('xdotool', ['windowmove', wid, '0', '0'], { env: xenv, timeout: 5000 });
      execFileSync('xdotool', ['windowsize', '--sync', wid, '1240', '820'], { env: xenv, timeout: 5000 });
      await readOwner("document.querySelector('#codex-dot-chat-toggle').click()");
      await until(async () => (await dotTargets()).length === 1 &&
        await readOwner("window.ompDesktop.codexDotStatus().then(s => s.visible === true)"));
      execFileSync('import', ['-window', wid, path.join(evidenceDir, 'assistant-two-workspaces-dot.png')],
        { env: xenv, timeout: 10000 });
      await readOwner("document.querySelector('#codex-dot-chat-toggle').click()");
      await until(async () => (await dotTargets()).length === 0);
    }
    await until(() => readOwner(`document.querySelector('.assistant-chat-row[data-row-id="${initialRow.id}"] .assistant-chat-title-btn')?.checkVisibility()`));
    await readOwner(`document.querySelector('.assistant-chat-row[data-row-id="${initialRow.id}"] .assistant-chat-title-btn').click()`);
    const restoredProvisional = await until(async () => {
      for (const target of (await targets()).filter(t => t.url.endsWith('/desktop/features/workspace/renderer/index.html'))) {
        const client = await connect(target.webSocketDebuggerUrl);
        try {
          const { result } = await client.send('Runtime.evaluate', { expression: `document.querySelector('#workspace-browser-slot')?.checkVisibility() &&
            document.querySelector('#workspace-browser-url')?.value === ${JSON.stringify(initialPage)} && !document.body.classList.contains('assistant-active')`, returnByValue: true });
          if (result.value) return target.webSocketDebuggerUrl;
        } finally { client.close(); }
      }
      return false;
    });
    assert.ok(restoredProvisional);
    assert.deepEqual((await targets()).filter(t => t.url === initialPage).map(t => t.id), [initialTarget.id]);

    const finalOwner = await connect(restoredProvisional);
    t.after(() => finalOwner.close());
    const readFinal = async expression => {
      const { result, exceptionDetails } = await finalOwner.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw Error(exceptionDetails.text);
      return result.value;
    };
    await until(() => readFinal('document.querySelector("#model-options-label").textContent.includes("test-reasoning")'));
    phase = 'checking automatic and intentional Browser tab selection';
    const tabs = () => readFinal(`[...document.querySelectorAll('#workspace-tablist [role=tab]')].map(t => [t.id,t.getAttribute('aria-selected')])`);
    assert.deepEqual(await tabs(), [['tab-browser', 'true']], 'A first background Browser must replace the unused New tab');
    assert.equal(await guestRead("document.querySelector('#manual-note').value"), draft.value);
    assert.equal(await guestRead('scrollY'), draft.scroll);
    await readFinal('document.querySelector("#workspace-new-tab").click()');
    assert.deepEqual(await tabs(), [['tab-browser', 'false'], ['tab-new', 'true']]);
    const returnToOwner = async surface => {
      await readFinal('document.querySelector("#assistant-nav").click()');
      await expandChat(readFinal, initialRow.id);
      const target = surface === 'browser' ? '[data-action-key="embedded-browser"]' : '.assistant-chat-title-btn';
      await readFinal(`document.querySelector('.assistant-chat-row[data-row-id="${initialRow.id}"] ${target}').click()`);
      await until(() => readFinal('!document.body.classList.contains("assistant-active") && !document.querySelector("#workspace-new-tab").disabled'));
    };
    // A new navigation by Dot updates the existing page but should not undo a
    // human's intentional New tab selection. Clicking its explicit Browser
    // action, in contrast, should select Browser without deleting the human tab.
    assert.equal((await callTool(211, 'omp_browser', { chatId: pid, action: 'snapshot' })).isError, false);
    await returnToOwner('chat');
    assert.deepEqual(await tabs(), [['tab-browser', 'false'], ['tab-new', 'true']]);
    await returnToOwner('browser');
    await until(() => readFinal('document.querySelector("#workspace-browser-slot").checkVisibility()'));
    assert.deepEqual(await tabs(), [['tab-browser', 'true'], ['tab-new', 'false']]);
    assert.deepEqual((await targets()).filter(t => t.url === initialPage).map(t => t.id), [initialTarget.id]);
    assert.equal(await guestRead("document.querySelector('#manual-note').value"), draft.value);
    assert.equal(await guestRead('scrollY'), draft.scroll);
    // Revoke OMP access from the actually selected chat, not a now-hidden previous renderer.
    phase = 'revoking OMP access from the currently presented owner';
    await readFinal('openSettings("ai-assistant")');
    await until(() => readFinal('!document.querySelector("#assistant-revoke-btn").disabled'), 10000);
    await readFinal('document.querySelector("#assistant-revoke-btn").click()');
    await until(() => readFinal('document.querySelector("#assistant-access-status").textContent === "Off"'), 10000);
    await readFinal('closeFullSettings()');
    const afterRevoke = await callTool(23, 'omp_projects', {});
    assert.equal(afterRevoke.isError, true);
    assert.match(afterRevoke.data.error, /Settings → Integrations → AI Assistant/);
    assert.equal((await manual(34, { action: 'snapshot' })).data.status, 'denied');

    // Quit app and verify persisted North journal in the exact same store contains DESKTOP-ROUND-TRIP-REPLY once!
    await window.close();
    window = null;
    phase = 'reopening both journals with the installed CLI';
    const { resolveScope, scan } = require('../sessions/catalog/omp-metadata.cjs');
    const scope = await resolveScope({ cwd: north, env: fixture.env, profile: fixture.profile, version: fixture.version });
    const fresh = (await scan(scope, undefined, () => {})).filter(row => row.cwd === north && row.id !== northSaved.id);
    assert.equal(fresh.length, 1, 'Expected one independent desktop-created journal in North');
    for (const [row, marker] of [[northSaved, 'DESKTOP-ROUND-TRIP-REPLY'], [fresh[0], 'NEW-DESKTOP-CHAT-REPLY']]) {
      const cli = await fixture.cliWriter(north, row.file || row.path);
      try {
        const state = await cli.command('get_state');
        assert.deepEqual([state.sessionId, state.sessionFile], [row.id, row.file || row.path]);
        const { messages } = await cli.command('get_messages_page');
        const text = m => m.content.filter(part => part.type === 'text').map(part => part.text).join('');
        assert.equal(messages.filter(m => m.role === 'assistant' && text(m).includes(marker)).length, 1);
        if (row === northSaved) {
          assert.ok(!messages.some(m => Array.isArray(m.content) && text(m).includes(OFF_BRANCH)));
          const storedImage = messages.flatMap(m => m.role === 'user' ? m.content : []).find(part => part.type === 'image');
          assert.equal(storedImage?.mimeType, 'image/png');
          assert.equal(storedImage?.data, image.data);
        }
      } finally { await cli.close(); }
    }
    assert.deepEqual(fs.readFileSync(control.file), controlBytes);
  });
