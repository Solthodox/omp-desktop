'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');

const { createResumeFixture } = require('../desktop/test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../desktop/test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../desktop/test/helpers/pinned-cli.cjs');
const { fixtureWindow, until, connect } = require('../desktop/test/helpers/electron-window.cjs');
const { createCallHost } = require('../desktop/features/live-assistant/call-host.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
if (process.platform !== 'linux') {
  console.error('desktop-performance.cjs requires Linux');
  process.exit(1);
}
if (!omp || !path.isAbsolute(omp) || !fs.existsSync(omp)) {
  console.error('OMP_DESKTOP_TEST_CLI must be set to an absolute path to omp');
  process.exit(1);
}

const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const worst = values => Math.max(...values);
const round = (n, digits = 3) => Number(n.toFixed(digits));

async function getPerfMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = Object.create(null);
  for (const m of metrics) map[m.name] = m.value;
  return map;
}

async function measureStartup() {
  const launchMs = [];
  const dclMs = [];
  for (let i = 0; i < 3; i++) {
    const fixture = await createResumeFixture(omp);
    let display, ui;
    try {
      fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
      const cwd = fixture.project(`boot-${i}`);
      display = await privateDisplay(fixture.root, fixture.env);
      const env = {
        ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
        OMP_PROFILE: 'qa',
        DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
      };
      const t0 = performance.now();
      ui = await fixtureWindow(env, { ...display, cwd });
      await ui.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1366, height: 810, deviceScaleFactor: 1, mobile: false,
      });
      // In-page rAF readiness predicate
      const navDcl = await ui.evaluate(`new Promise((resolve, reject) => {
        const deadline = performance.now() + 25000;
        const tick = () => {
          const el = document.querySelector('#prompt-text');
          if (typeof connected !== 'undefined' && connected && !busy && el && !el.disabled) {
            const nav = performance.getEntriesByType('navigation')[0];
            resolve(nav ? nav.domContentLoadedEventEnd - nav.startTime : null);
            return;
          }
          if (performance.now() > deadline) { reject(new Error('startup readiness timeout')); return; }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })`);
      const elapsed = performance.now() - t0;
      launchMs.push(round(elapsed, 2));
      if (typeof navDcl === 'number') dclMs.push(round(navDcl, 2));
    } finally {
      try { await ui?.close(); } finally {
        try { await display?.close(); } finally {
          await fixture.close();
        }
      }
    }
  }
  return {
    runs: 3,
    launchMs: { median: round(median(launchMs), 2), worst: round(worst(launchMs), 2), samples: launchMs },
    domContentLoadedMs: { median: round(median(dclMs), 2), worst: round(worst(dclMs), 2), samples: dclMs },
  };
}

async function measureRendererWorkloads() {
  const fixture = await createResumeFixture(omp);
  let display, ui;
  try {
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
    const cwd = fixture.project('bench');
    display = await privateDisplay(fixture.root, fixture.env);
    const env = {
      ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      OMP_PROFILE: 'qa',
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
    };
    ui = await fixtureWindow(env, { ...display, cwd });
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 810, deviceScaleFactor: 1, mobile: false,
    });
    await ui.cdp.send('Performance.enable');
    await ui.cdp.send('HeapProfiler.enable');
    await until(() => ui.evaluate('connected && !busy && !document.querySelector("#prompt-text").disabled'), 25000);

    // 1. Sidebar: 200 rows across 20 folders, 50-row batches
    const sidebarResult = await ui.evaluate(`(async () => {
      const folders = Array.from({ length: 20 }, (_, i) => '/tmp/bench-folder-' + i);
      const makeRows = () => Array.from({ length: 200 }, (_, i) => ({
        id: 'sess-' + i,
        cwd: folders[i % 20],
        title: 'Bench session ' + i,
        updatedAt: Date.now() - i * 1000,
        pinned: i % 17 === 0,
      }));
      const busyIds = new Set(Array.from({ length: 15 }, (_, i) => 'sess-' + (i * 13)));
      const unreadIds = new Set(Array.from({ length: 25 }, (_, i) => 'sess-' + (i * 7 + 1)));

      const runOnce = async () => {
        sessionNavigator.clearRows();
        const rows = makeRows();
        const t0 = performance.now();
        for (let b = 0; b < 200; b += 50) {
          for (let j = b; j < b + 50; j++) sessionNavigator.addRow(rows[j]);
        }
        const tPop = performance.now() - t0;
        const t1 = performance.now();
        sessionNavigator.setActivityState({ busyIds: [...busyIds], unreadIds: [...unreadIds] });
        const tAct = performance.now() - t1;

        // Measure group attribute mutations when adding 1 new row to an already-populated sidebar
        let attrMutations = 0;
        const obs = new MutationObserver(records => {
          for (const r of records) {
            if (r.type === 'attributes' && r.target.matches && r.target.matches('button[data-session-group]')) {
              attrMutations++;
            }
          }
        });
        obs.observe(document.querySelector('#sessions'), {
          subtree: true, attributes: true, attributeFilter: ['data-busy', 'data-unread'],
        });
        sessionNavigator.addRow({
          id: 'sess-extra',
          cwd: folders[0],
          title: 'Extra row',
          updatedAt: Date.now(),
          pinned: false,
        });
        await new Promise(r => requestAnimationFrame(r));
        obs.disconnect();
        return { popMs: tPop, actMs: tAct, singleAddGroupAttrMutations: attrMutations };
      };

      await runOnce(); // warm-up
      const pop = [], act = [], muts = [];
      for (let i = 0; i < 5; i++) {
        const r = await runOnce();
        pop.push(r.popMs);
        act.push(r.actMs);
        muts.push(r.singleAddGroupAttrMutations);
      }
      sessionNavigator.clearRows();
      return { pop, act, muts };
    })()`);

    // 2. Long history & turn-rail: 100 alternating user/assistant pairs
    const historyPop = [], historyInsertions = [], historyLayoutDelta = [], historyStyleDelta = [];
    let historyMarkerCount = 0, historyFirstLabel = '', historyLastLabel = '', emptyDomNodes = 0;
    for (let rep = -1; rep < 5; rep++) {
      const m0 = await getPerfMetrics(ui.cdp);
      const res = await ui.evaluate(`(async () => {
        const turns = [];
        for (let i = 0; i < 100; i++) {
          turns.push({ id: 'u-' + i, role: 'user', text: 'User prompt number ' + (i + 1) + ' with synthetic content' });
          turns.push({ id: 'a-' + i, role: 'assistant', text: 'Assistant reply number ' + (i + 1) + ' with synthetic content' });
        }
        let railInsertions = 0;
        const railList = document.querySelector('#turn-rail-list');
        const obs = new MutationObserver(records => {
          for (const r of records) {
            if (r.addedNodes.length > 0) railInsertions++;
          }
        });
        obs.observe(railList, { childList: true });
        const t0 = performance.now();
        installHistory(turns);
        while (loadOlderHistoryChunk()) {}
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const elapsed = performance.now() - t0;
        obs.disconnect();
        const btns = Array.from(railList.querySelectorAll('.turn-rail-button'));
        return {
          elapsed,
          railInsertions,
          markerCount: btns.length,
          firstLabel: btns[0]?.getAttribute('aria-label') || '',
          lastLabel: btns[btns.length - 1]?.getAttribute('aria-label') || '',
        };
      })()`);
      const m1 = await getPerfMetrics(ui.cdp);
      if (rep >= 0) {
        historyPop.push(round(res.elapsed, 2));
        historyInsertions.push(res.railInsertions);
        historyLayoutDelta.push(Math.round((m1.LayoutCount || 0) - (m0.LayoutCount || 0)));
        historyStyleDelta.push(Math.round((m1.RecalcStyleCount || 0) - (m0.RecalcStyleCount || 0)));
        historyMarkerCount = res.markerCount;
        historyFirstLabel = res.firstLabel;
        historyLastLabel = res.lastLabel;
      }
      await ui.evaluate(`installHistory([]);`);
      const mEmpty = await getPerfMetrics(ui.cdp);
      emptyDomNodes = Math.round(mEmpty.Nodes || 0);
    }

    // 3. Synthetic 128-delta burst via applyTurn
    const burstResult = await ui.evaluate(`(async () => {
      const runOnce = async () => {
        installHistory([]);
        const msgId = 'synth-burst-1';
        const gen = owner;
        let mutationBatches = 0;
        const turnsEl = document.querySelector('#turns');
        const obs = new MutationObserver(records => { mutationBatches += records.length; });
        obs.observe(turnsEl, { childList: true, subtree: true, characterData: true });
        const t0 = performance.now();
        for (let i = 0; i < 128; i++) {
          applyTurn({ kind: 'delta', messageId: msgId, role: 'assistant', text: String.fromCharCode(65 + (i % 26)), generation: gen });
        }
        const body = turnsEl.querySelector('li[data-role="assistant"] .message-body');
        const textNodeCount = body ? Array.from(body.childNodes).filter(n => n.nodeType === Node.TEXT_NODE).length : -1;
        const preFinalTextLen = body ? body.textContent.length : 0;
        applyTurn({ kind: 'final', messageId: msgId, role: 'assistant', text: 'A'.repeat(128), generation: gen });
        const elapsed = performance.now() - t0;
        await new Promise(r => requestAnimationFrame(r));
        obs.disconnect();
        return { elapsed, textNodeCount, preFinalTextLen, mutationBatches };
      };
      await runOnce();
      const times = [], nodes = [], batches = [], lens = [];
      for (let i = 0; i < 5; i++) {
        const r = await runOnce();
        times.push(r.elapsed);
        nodes.push(r.textNodeCount);
        batches.push(r.mutationBatches);
        lens.push(r.preFinalTextLen);
      }
      installHistory([]);
      return { times, nodes, batches, lens };
    })()`);

    // 4. Idle 2s interval (neither native tab selected) + 5 panel switches
    await ui.cdp.send('HeapProfiler.collectGarbage');
    const idleStart = await getPerfMetrics(ui.cdp);
    await new Promise(r => setTimeout(r, 2000));
    const idleEnd = await getPerfMetrics(ui.cdp);
    await ui.cdp.send('HeapProfiler.collectGarbage');
    const idleHeapAfter = await getPerfMetrics(ui.cdp);

    return {
      sidebar: {
        rows: 200,
        folders: 20,
        populateMs: { median: round(median(sidebarResult.pop), 2), worst: round(worst(sidebarResult.pop), 2) },
        activityMs: { median: round(median(sidebarResult.act), 2), worst: round(worst(sidebarResult.act), 2) },
        singleAddGroupAttrMutations: {
          median: median(sidebarResult.muts),
          worst: worst(sidebarResult.muts),
        },
      },
      longHistory: {
        pairs: 100,
        elapsedMs: { median: round(median(historyPop), 2), worst: round(worst(historyPop), 2) },
        railInsertions: { median: median(historyInsertions), worst: worst(historyInsertions) },
        layoutDelta: { median: median(historyLayoutDelta), worst: worst(historyLayoutDelta) },
        recalcStyleDelta: { median: median(historyStyleDelta), worst: worst(historyStyleDelta) },
        markerCount: historyMarkerCount,
        labelsOk: historyFirstLabel.includes('User prompt number 1') && historyLastLabel.includes('User prompt number 100'),
        emptyDomNodes,
      },
      deltaBurst: {
        chunks: 128,
        elapsedMs: { median: round(median(burstResult.times), 2), worst: round(worst(burstResult.times), 2) },
        textNodesBeforeFinal: { median: median(burstResult.nodes), worst: worst(burstResult.nodes) },
        preFinalTextLen: burstResult.lens[0],
        mutationBatches: { median: median(burstResult.batches), worst: worst(burstResult.batches) },
      },
      idleWorkspace2s: {
        taskDurationMs: round(((idleEnd.TaskDuration || 0) - (idleStart.TaskDuration || 0)) * 1000, 2),
        domNodes: Math.round(idleHeapAfter.Nodes || 0),
        jsHeapMiB: round((idleHeapAfter.JSHeapUsedSize || 0) / (1024 * 1024), 2),
      },
    };
  } finally {
    try { await ui?.close(); } finally {
      try { await display?.close(); } finally {
        await fixture.close();
      }
    }
  }
}

async function measureStreamingScrollFollow() {
  const fixture = await createResumeFixture(omp);
  let display, ui;
  try {
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
    const cwd = fixture.project('stream');
    display = await privateDisplay(fixture.root, fixture.env);
    const env = {
      ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      OMP_PROFILE: 'qa',
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
    };
    ui = await fixtureWindow(env, { ...display, cwd });
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1366, height: 810, deviceScaleFactor: 1, mobile: false,
    });
    await ui.cdp.send('Performance.enable');
    await until(() => ui.evaluate('connected && !busy && !document.querySelector("#prompt-text").disabled'), 25000);

    const m0 = await getPerfMetrics(ui.cdp);
    await ui.evaluate(`(() => {
      window.__frameGaps = [];
      window.__lastFrame = performance.now();
      window.__trackingFrames = true;
      const loop = now => {
        if (!window.__trackingFrames) return;
        window.__frameGaps.push(now - window.__lastFrame);
        window.__lastFrame = now;
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      const el = document.querySelector('#prompt-text');
      el.value = 'scroll follow fixture';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#send-prompt').click();
    })()`);
    await until(() => ui.evaluate('document.querySelector("#turns").textContent.includes("END-SCROLL") && !busy && !turnBusy'), 30000);
    const frameStats = await ui.evaluate(`(() => {
      window.__trackingFrames = false;
      const gaps = window.__frameGaps.slice(1);
      return { frames: gaps.length, maxGapMs: gaps.length ? Math.max(...gaps) : 0 };
    })()`);
    const m1 = await getPerfMetrics(ui.cdp);
    return {
      layoutCount: Math.round((m1.LayoutCount || 0) - (m0.LayoutCount || 0)),
      recalcStyleCount: Math.round((m1.RecalcStyleCount || 0) - (m0.RecalcStyleCount || 0)),
      scriptDurationMs: round(((m1.ScriptDuration || 0) - (m0.ScriptDuration || 0)) * 1000, 2),
      taskDurationMs: round(((m1.TaskDuration || 0) - (m0.TaskDuration || 0)) * 1000, 2),
      domNodes: Math.round(m1.Nodes || 0),
      maxFrameGapMs: round(frameStats.maxGapMs, 2),
    };
  } finally {
    try { await ui?.close(); } finally {
      try { await display?.close(); } finally {
        await fixture.close();
      }
    }
  }
}

async function measureIdleLiveBar() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-perf-bar-'));
  let display, ui, page;
  try {
    const userData = path.join(home, 'electron');
    fs.mkdirSync(userData, { mode: 0o700 });
    fs.writeFileSync(path.join(userData, 'live-assistant-preferences.json'),
      JSON.stringify({ preferredVoiceService: 'omp', shortcut: 'off' }), { mode: 0o600 });
    const env = {
      HOME: home, XDG_RUNTIME_DIR: home,
      XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_DATA_HOME: path.join(home, 'data'),
      GIO_USE_VFS: 'local', GIO_USE_VOLUME_MONITOR: 'unix',
      GSETTINGS_BACKEND: 'memory', GTK_USE_PORTAL: '0', GVFS_DISABLE_FUSE: '1',
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8',
    };
    display = await privateDisplay(home, env);
    ui = await fixtureWindow({ ...env, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
      { ...display, entrypoint: 'desktop/test/helpers/live-bar-app.cjs', binary: require('electron') });
    const pages = async () => (await (await fetch('http://127.0.0.1:' + ui.debugPort + '/json/list')).json());
    const bar = await until(async () => (await pages()).find(p => p.url.endsWith('/live-assistant/renderer/index.html')));
    page = await connect(bar.webSocketDebuggerUrl);
    await page.send('Performance.enable');
    await new Promise(r => setTimeout(r, 300));
    const m0 = await getPerfMetrics(page);
    await new Promise(r => setTimeout(r, 2000));
    const m1 = await getPerfMetrics(page);
    return {
      taskDurationMs: round(((m1.TaskDuration || 0) - (m0.TaskDuration || 0)) * 1000, 2),
      scriptDurationMs: round(((m1.ScriptDuration || 0) - (m0.ScriptDuration || 0)) * 1000, 2),
      domNodes: Math.round(m1.Nodes || 0),
    };
  } finally {
    page?.close();
    try { await ui?.close(); } finally {
      try { await display?.close(); } finally {
        await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
    }
  }
}

async function measureCallHostMeterBytes() {
  const MAIN_PAGE = pathToFileURL(path.join(__dirname, '..', 'desktop', 'features', 'workspace', 'renderer', 'index.html')).href;
  const CALL_PAGE = pathToFileURL(path.join(__dirname, '..', 'desktop', 'features', 'live-assistant', 'renderer', 'index.html')).href;
  const sent = [];
  class FakeWebContents {
    constructor() { this.id = 1; this.mainFrame = { url: CALL_PAGE }; this.destroyed = false; }
    isDestroyed() { return this.destroyed; }
    send(channel, payload) { sent.push({ channel, payload }); }
    setWindowOpenHandler() {}
    on() {}
    once() {}
    session = { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  }
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = { x: options.x || 0, y: options.y || 0, width: options.width || 400, height: options.height || 80 };
      this.destroyed = false;
      this.visible = true;
      this.webContents = new FakeWebContents();
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    isMinimized() { return false; }
    getBounds() { return { ...this.bounds }; }
    setBounds(next) { this.bounds = { ...next }; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    focus() {}
    moveTop() {}
    destroy() { this.destroyed = true; this.webContents.destroyed = true; }
    close() { this.destroy(); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setSkipTaskbar() {}
    setIgnoreMouseEvents() {}
    loadFile() { setImmediate(() => { this.emit('ready-to-show'); this.emit('did-finish-load'); }); return Promise.resolve(); }
  }
  const ipcMain = { handle() {}, removeHandler() {} };
  const screen = { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }), getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) };
  const dialog = { showMessageBox: async () => ({ response: 0 }) };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-perf-call-'));
  try {
    const host = createCallHost({ BrowserWindow: FakeWindow, ipcMain, screen, dialog, mainPageUrl: MAIN_PAGE, userDataDir: tmpDir, env: {}, geminiConnection: null });
    const mainContents = { id: 99, isDestroyed: () => false, mainFrame: { url: MAIN_PAGE } };
    const writer = { model: { provider: 'fixture', id: 'offline' }, startLive: async () => ({ status: 'ready' }), stopLive: async () => ({ status: 'stopped' }) };
    await host.open({ writer, contents: mainContents, sessionId: 's1', generation: 1, view: {}, current: () => true, abort: async () => ({ status: 'idle' }), showMain: () => {} });
    // Populate captions
    for (let i = 0; i < 20; i++) {
      host.voice(writer, { type: 'live_transcript', role: i % 2 ? 'assistant' : 'user', text: 'Caption line ' + i + ' ' + 'x'.repeat(80), final: true });
    }
    sent.length = 0;
    for (let i = 0; i < 100; i++) {
      host.voice(writer, { type: 'live_levels', input: (i % 10) / 10, output: ((i + 3) % 10) / 10 });
    }
    const totalBytes = sent.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.payload)), 0);
    await host.shutdown();
    return { frames: 100, packetsSent: sent.length, totalBytes };
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

(async () => {
  const startup = await measureStartup();
  const renderer = await measureRendererWorkloads();
  const streaming = await measureStreamingScrollFollow();
  const idleLiveBar2s = await measureIdleLiveBar();
  const callHostMeter = await measureCallHostMeterBytes();
  console.log(JSON.stringify({
    startup,
    ...renderer,
    streamingScrollFollow: streaming,
    idleLiveBar2s,
    callHostMeter,
  }, null, 2));
})().catch(err => {
  console.error(err);
  process.exit(1);
});
