'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const load = () => import('./plugin/backend.mjs');
const PNG = blobSizedPng('computer-use-backend');

function pinnedTools() {
  const t = (name, props = [], required = []) => ({ name, inputSchema: { type: 'object', properties: Object.fromEntries(props.map(p => [p, { type: 'string' }])), ...(required.length && { required }) } });
  return [
    t('doctor'), t('list_apps'), t('list_windows'), t('focused_window'),
    t('get_app_state', ['app_name_or_bundle_identifier', 'window_id', 'pid', 'max_nodes', 'max_depth', 'include_screenshot', 'max_width', 'max_height', 'max_bytes', 'scale', 'format', 'quality', 'verbose']),
    t('screenshot', ['window_id', 'pid', 'app_id', 'wm_class', 'title', 'raise_window', 'full_screen', 'max_width', 'max_height', 'max_bytes', 'scale', 'format', 'quality']),
    t('activate_window', ['window_id', 'pid', 'app_id', 'wm_class', 'title']),
    t('type_text', ['text', 'window_id', 'pid', 'title'], ['text']),
    t('press_key', ['key', 'window_id', 'pid', 'title'], ['key']),
    t('click', ['element_index', 'snapshot_id', 'role', 'name', 'text', 'states', 'x', 'y', 'button', 'click_count', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title', 'relative', 'delivery']),
    t('scroll', ['element_index', 'snapshot_id', 'x', 'y', 'direction', 'pages', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title', 'relative', 'delivery'], ['direction']),
    t('drag', ['start_x', 'start_y', 'end_x', 'end_y', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title', 'delivery'], ['start_x', 'start_y', 'end_x', 'end_y']),
    t('perform_action', ['element_index', 'snapshot_id', 'element_identifier', 'role', 'name', 'text', 'states', 'action', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title']),
    t('set_value', ['element_index', 'snapshot_id', 'element_identifier', 'role', 'name', 'text', 'states', 'value', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title'], ['value']),
    t('move_window', ['window_id', 'pid', 'app_id', 'wm_class', 'title', 'x', 'y'], ['x', 'y']),
    t('resize_window', ['window_id', 'pid', 'app_id', 'wm_class', 'title', 'width', 'height'], ['width', 'height']),
  ];
}

function legacyTools() {
  let tools = pinnedTools();
  tools = tools.filter(t => t.name !== 'list_windows' || true).map(tool => {
    const copy = { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties } } };
    delete copy.inputSchema.properties.snapshot_id;
    if (['perform_action', 'set_value'].includes(copy.name)) {
      for (const key of ['window_id', 'pid', 'app_id', 'wm_class', 'window_title']) delete copy.inputSchema.properties[key];
    }
    if (copy.name === 'drag') {
      for (const key of ['window_id', 'pid', 'app_id', 'wm_class', 'window_title', 'delivery']) delete copy.inputSchema.properties[key];
    }
    return copy;
  });
  return tools;
}

const HELPER_TEMPLATE = `#!/usr/bin/python3
import base64, json, os, signal, subprocess, sys, time
MODE = __MODE__
LOG = __LOG__
TOOLS = __TOOLS__
PNG = base64.b64decode(__PNG__)
def log(obj):
    with open(LOG, 'a') as f: f.write(json.dumps(obj) + '\\n')
def send(obj):
    sys.stdout.write(json.dumps(obj) + '\\n'); sys.stdout.flush()
log({'event': 'startup', 'env': sorted(os.environ.keys()), 'path': os.environ.get('PATH'), 'home': os.environ.get('HOME')})
for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try: req = json.loads(line)
    except Exception: continue
    method = req.get('method'); rid = req.get('id')
    if method and method.startswith('notifications/'):
        log({'method': method}); continue
    if method != 'tools/call': log({'method': method, 'params': req.get('params')})
    else: log({'method': method, 'params': req.get('params')})
    if method == 'initialize':
        if MODE == 'bad-json':
            sys.stdout.write('not-json\\n'); sys.stdout.flush(); continue
        info = {'name': 'codex-computer-use-linux', 'version': '0.3.1-linux-alpha1' if MODE == 'legacy' else '0.7.67'}
        if MODE == 'wrong-name': info['name'] = 'other-server'
        if MODE == 'wrong-version': info['version'] = '9.9.9'
        send({'jsonrpc':'2.0','id':rid,'result':{'protocolVersion':'2025-06-18','capabilities':{'tools':{}},'serverInfo':info}}); continue
    if method == 'tools/list':
        if MODE == 'oversized':
            sys.stdout.write('{"jsonrpc":"2.0","id":2,"result":{"tools":[],"pad":"' + 'a' * (9*1024*1024) + '"}}\\n'); sys.stdout.flush(); continue
        if MODE == 'server-request':
            send({'jsonrpc':'2.0','id':999,'method':'roots/list','params':{}}); continue
        send({'jsonrpc':'2.0','id':rid,'result':{'tools':TOOLS}}); continue
    if method == 'tools/call':
        name = req['params']['name']; args = req['params'].get('arguments', {})
        if MODE == 'stuck': time.sleep(30); continue
        if MODE == 'detached-indicator' and name == 'type_text':
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            indicator = subprocess.Popen(
                ['/usr/bin/sleep', '30'], close_fds=False, start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            log({'event': 'indicator', 'pid': indicator.pid})
            time.sleep(30); continue
        if MODE == 'exit-on-call': os._exit(0)
        if MODE == 'wrong-id':
            send({'jsonrpc':'2.0','id':999,'result':{}}); continue
        if MODE == 'mcp-error':
            send({'jsonrpc':'2.0','id':rid,'error':{'code':-32000,'message':'window not found at /home/secret/path'}}); continue
        if name == 'doctor':
            if MODE == 'doctor-error':
                send({'jsonrpc':'2.0','id':rid,'error':{'code':-32000,'message':'doctor failed at /home/secret/doctor'}}); continue
            report = {'platform': {'os':'linux','arch':'x64','xdg_session_type':'x11','xdg_current_desktop':'Xvfb','display':':99','xauthority':'/home/secret/xauth'},
              'readiness': {'can_build_accessibility_tree': True, 'can_query_windows': True, 'can_focus_windows': False,
                            'can_send_development_input': True, 'can_capture_screenshots': False, 'screenshot_capture_status': 'unavailable',
                            'blockers': ['portal org.freedesktop.portal.Screenshot at /home/secret/portal failed']},
              'note': 'command=/usr/bin/secret'}
            send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'text','text':json.dumps(report)}]}}); continue
        if MODE == 'is-error':
            send({'jsonrpc':'2.0','id':rid,'result':{'isError':True,'content':[{'type':'text','text':'window focused failed /home/secret'}]}}); continue
        if name == 'screenshot':
            if MODE == 'bad-image':
                send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'image','data':'AAAA','mimeType':'image/png'},{'type':'text','text':json.dumps({'width':1,'height':1})}]}}); continue
            if MODE == 'big-image':
                big = base64.b64encode(b'\\x89PNG\\r\\n\\x1a\\n' + b'0'*(2*1024*1024+10)).decode()
                send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'image','data':big,'mimeType':'image/png'},{'type':'text','text':json.dumps({'width':1,'height':1})}]}}); continue
            if MODE == 'missing-image':
                send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'text','text':json.dumps({'width':32,'height':32,'format':'png'})}]}}); continue
            cap = {'width': 32, 'height': 32, 'coordinate_width': 64, 'coordinate_height': 64, 'scale': 0.5,
                   'resized': True, 'format': 'png', 'source': 'x11', 'bytes': len(PNG), 'original_bytes': len(PNG),
                   'max_bytes': 2097152, 'cropped_to_window': bool(args.get('window_id')), 'window_title': 'Fixture' if args.get('window_id') else None}
            if MODE == 'crop-fallback': cap['cropped_to_window'] = False
            send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'image','data':base64.b64encode(PNG).decode(),'mimeType':'image/png'},{'type':'text','text':json.dumps(cap)}]}}); continue
        if name == 'get_app_state':
            out = {'backend':'x11','window_context': {'window_id': 11, 'title': 'Fixture', 'pid': 222, 'focused': True, 'bounds': {'x':0,'y':0,'width':300,'height':200}},
                   'accessibility_tree': [{'index':0,'parent_index':None,'depth':0,'object_ref':'secret-ref','role':'frame','name':'Fixture','child_count':2,'bounds':{'x':0,'y':0,'width':300,'height':200},'states':['focused'],'actions':[],'value':None,'text':None,'supports_editable_text':False},
                                          {'index':1,'parent_index':0,'depth':1,'object_ref':'secret-ref-1','role':'entry','name':'Target','child_count':0,'bounds':{'x':10,'y':10,'width':100,'height':30},'states':[],'actions':[{'index':0,'name':'activate','description':'','keybinding':''}],'value':None,'text':{'character_count':0},'supports_editable_text':True}],
                   'accessibility_tree_raw_count': 2, 'accessibility_tree_truncated': False, 'tree_scoped': True,
                   'accessibility_error': None, 'readiness': {'can_build_accessibility_tree': True}, 'message': 'Read /home/secret/file', 'diagnostics': {'secret':'x'}}
            if MODE != 'legacy': out['snapshot_id'] = 'snap-1'
            send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'text','text':json.dumps(out)}]}}); continue
        if name == 'list_windows':
            out = {'backend':'x11','windows':[{'window_id':11,'title':'Fixture','app_id':'fixture','wm_class':'Fixture','pid':222,'bounds':{'x':0,'y':0,'width':300,'height':200},'focused':True,'hidden':False,'backend':'x11','terminal':{'command':'secret --cmd'}}], 'error':None, 'permissions_hint':None, 'note':'listed'}
            if MODE == 'list-partial': out['error'] = 'partial backend error /home/secret'
            send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'text','text':json.dumps(out)}]}}); continue
        if name == 'focused_window':
            out = {'backend':'x11','focused_window':{'window_id':11,'title':'Fixture','pid':222,'focused':True,'bounds':{'x':0,'y':0,'width':300,'height':200}},'error':None,'message':'focused'}
            send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'text','text':json.dumps(out)}]}}); continue
        send({'jsonrpc':'2.0','id':rid,'result':{'content':[{'type':'text','text':json.dumps({'ok':True,'implemented':True,'action':name,'message':'done /home/secret','received':{'text':'secret input'}})}]}}); continue
    send({'jsonrpc':'2.0','id':rid,'error':{'code':-32601,'message':'unsupported'}})
`;

function makeFixture({ mode = 'ok', tools = pinnedTools(), extraEnv = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-backend-'));
  const runtime = path.join(root, 'runtime'), home = path.join(root, 'home');
  fs.mkdirSync(runtime, { mode: 0o700 });
  fs.mkdirSync(home, { mode: 0o700 });
  const helper = path.join(root, 'codex-computer-use-linux');
  const log = path.join(root, 'helper.log');
  const script = HELPER_TEMPLATE
    .replace('__MODE__', JSON.stringify(mode))
    .replace('__LOG__', JSON.stringify(log))
    .replace('__TOOLS__', JSON.stringify(tools))
    .replace('__PNG__', JSON.stringify(PNG.toString('base64')));
  fs.writeFileSync(helper, script, { mode: 0o700 });
  const env = {
    HOME: home, XDG_RUNTIME_DIR: runtime, OMP_COMPUTER_USE_LINUX_BIN: helper,
    OPENAI_API_KEY: 'SECRET-KEY', CODEX_COMPUTER_USE_ENABLE_SHELL: '1', OMP_TEST_SECRET: 'do-not-pass',
    ...extraEnv,
  };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  const readLog = () => {
    if (!fs.existsSync(log)) return [];
    return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  return { root, runtime, home, helper, log, env, cleanup, readLog };
}

test('helper path validation rejects unsafe overrides and missing files', async () => {
  const { resolveHelper } = await load();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-path-'));
  try {
    const env = { OMP_COMPUTER_USE_LINUX_BIN: 'relative/helper' };
    assert.equal(resolveHelper(env).ok, false);
    assert.match(resolveHelper(env).error, /absolute/);
    assert.match(resolveHelper({ OMP_COMPUTER_USE_LINUX_BIN: path.join(root, 'missing') }).error, /not found|Install Codex Desktop/);
    const target = path.join(root, 'real'); fs.writeFileSync(target, '#!/bin/sh\n', { mode: 0o700 });
    const link = path.join(root, 'link'); fs.symlinkSync(target, link);
    assert.equal(resolveHelper({ OMP_COMPUTER_USE_LINUX_BIN: link }).ok, false);
    fs.chmodSync(target, 0o777);
    assert.equal(resolveHelper({ OMP_COMPUTER_USE_LINUX_BIN: target }).ok, false);
    fs.chmodSync(target, 0o600);
    assert.equal(resolveHelper({ OMP_COMPUTER_USE_LINUX_BIN: target }).code, 'not-executable');
    fs.chmodSync(target, 0o755);
    assert.equal(resolveHelper({ OMP_COMPUTER_USE_LINUX_BIN: root + '/../' + path.basename(root) + '/real' }).ok, false);
    fs.chmodSync(target, 0o700);
    const ok = resolveHelper({ OMP_COMPUTER_USE_LINUX_BIN: target });
    assert.equal(ok.ok, true);
    assert.equal(ok.source, 'override');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('child environment is an allowlist with fixed system PATH', async () => {
  const { buildChildEnvironment } = await load();
  const child = buildChildEnvironment({
    HOME: '/tmp/home', DISPLAY: ':99', XAUTHORITY: '/tmp/xauth', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus',
    XDG_RUNTIME_DIR: '/tmp/runtime', AT_SPI_BUS_ADDRESS: 'unix:path=/tmp/atspi', LANG: 'C',
    PATH: '/home/user/bin:/usr/bin', OPENAI_API_KEY: 'secret', ANTHROPIC_API_KEY: 'secret',
    OMP_COMPUTER_USE_LINUX_BIN: '/tmp/helper', COMPUTER_USE_LINUX_ENABLE_SHELL: '1', CODEX_COMPUTER_USE_ENABLE_REPL: '1',
  });
  assert.equal(child.PATH, '/usr/bin:/bin');
  assert.equal(child.HOME, '/tmp/home');
  assert.equal(child.DISPLAY, ':99');
  assert.equal(child.XDG_RUNTIME_DIR, '/tmp/runtime');
  assert.equal(child.AT_SPI_BUS_ADDRESS, 'unix:path=/tmp/atspi');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OMP_COMPUTER_USE_LINUX_BIN', 'COMPUTER_USE_LINUX_ENABLE_SHELL', 'CODEX_COMPUTER_USE_ENABLE_REPL']) {
    assert.equal(Object.hasOwn(child, key), false, `${key} must not reach the helper`);
  }
  const persisted = buildChildEnvironment({ HOME: '/tmp/home', COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP: '1' });
  assert.equal(persisted.COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP, '1');
});

test('runtime directory and lock file must be uid-owned and private', async () => {
  const { resolveLock } = await load();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-lock-'));
  try {
    assert.equal(resolveLock({}).ok, false);
    assert.equal(resolveLock({ XDG_RUNTIME_DIR: 'relative' }).ok, false);
    const loose = path.join(root, 'loose'); fs.mkdirSync(loose, { mode: 0o777 }); fs.chmodSync(loose, 0o777);
    assert.equal(resolveLock({ XDG_RUNTIME_DIR: loose }).ok, false);
    const good = path.join(root, 'good'); fs.mkdirSync(good, { mode: 0o700 });
    const link = path.join(root, 'link'); fs.symlinkSync(good, link);
    assert.equal(resolveLock({ XDG_RUNTIME_DIR: link }).ok, false);
    const first = resolveLock({ XDG_RUNTIME_DIR: good });
    assert.equal(first.ok, true);
    assert.equal(path.basename(first.path), 'omp-desktop-computer-use.lock');
    assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);
    fs.rmSync(first.path);
    fs.symlinkSync(path.join(root, 'elsewhere'), first.path);
    assert.equal(resolveLock({ XDG_RUNTIME_DIR: good }).ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('probeBackend handshakes, runs doctor, sanitizes diagnostics and releases the lock', async () => {
  const { probeBackend } = await load();
  const fixture = makeFixture();
  try {
    const result = await probeBackend({ env: fixture.env, startupTimeoutMs: 2000, actionTimeoutMs: 2000 });
    assert.equal(result.status, 'ready');
    assert.equal(result.server.name, 'codex-computer-use-linux');
    assert.equal(result.server.version, '0.7.67');
    assert.equal(result.helper.source, 'override');
    assert.equal(result.readiness.accessibility.state, 'ready');
    assert.equal(result.readiness.windowTargeting.state, 'unavailable');
    assert.equal(result.readiness.screenshot.state, 'unavailable');
    assert.equal(result.readiness.input.state, 'ready');
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /\/home\/secret|xauth|portal failed|command=|\/usr\/bin\/secret/,
      'raw paths, commands and doctor text must not be returned');
    const startup = fixture.readLog().find(entry => entry.event === 'startup');
    assert.ok(startup);
    assert.equal(startup.path, '/usr/bin:/bin');
    assert.equal(startup.env.includes('OPENAI_API_KEY'), false);
    assert.equal(startup.env.includes('OMP_COMPUTER_USE_LINUX_BIN'), false);
    const second = await probeBackend({ env: fixture.env, startupTimeoutMs: 2000, actionTimeoutMs: 2000 });
    assert.equal(second.status, 'ready', 'the probe must close its child and release the lock');
  } finally { fixture.cleanup(); }
});

test('probeBackend reports legacy limitations, unsupported servers and doctor errors without leaking paths', async () => {
  const { probeBackend } = await load();
  const legacy = makeFixture({ mode: 'legacy', tools: legacyTools() });
  try {
    const result = await probeBackend({ env: legacy.env, startupTimeoutMs: 2000, actionTimeoutMs: 2000 });
    assert.equal(result.status, 'ready');
    assert.equal(result.server.version, '0.3.1-linux-alpha1');
    assert.equal(result.capabilities.supports.snapshotId, false);
    assert.equal(result.capabilities.supports.targetedDrag, false);
    assert.ok(result.limitations.some(item => /0\.3\.1-linux-alpha1/.test(item)));
  } finally { legacy.cleanup(); }
  for (const [mode, pattern] of [['wrong-name', /codex-computer-use-linux/], ['wrong-version', /Unsupported computer-use helper version/], ['doctor-error', /doctor failed/]]) {
    const fixture = makeFixture({ mode });
    try {
      const result = await probeBackend({ env: fixture.env, startupTimeoutMs: 2000, actionTimeoutMs: 2000 });
      assert.equal(result.status, 'unavailable');
      assert.match(result.diagnostic, pattern);
      assert.doesNotMatch(JSON.stringify(result), /\/home\/secret/);
    } finally { fixture.cleanup(); }
  }
});

test('probeBackend reports busy while another owner holds the lock', async () => {
  const { probeBackend, resolveLock } = await load();
  const fixture = makeFixture();
  fs.writeFileSync(resolveLock(fixture.env).path, '', { mode: 0o600 });
  const holder = spawn('/usr/bin/flock', ['-n', resolveLock(fixture.env).path, '/usr/bin/sleep', '5'], { stdio: 'ignore' });
  try {
    await new Promise(resolve => setTimeout(resolve, 150));
    const result = await probeBackend({ env: fixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
    assert.equal(result.status, 'busy');
  } finally {
    holder.kill('SIGKILL');
    fixture.cleanup();
  }
});

test('backend rejects invalid protocol frames, oversized replies and unexpected responses', async () => {
  const { createBackend } = await load();
  for (const mode of ['bad-json', 'oversized', 'server-request']) {
    const fixture = makeFixture({ mode });
    const backend = createBackend({ env: fixture.env, startupTimeoutMs: 6000, actionTimeoutMs: 1500 });
    try {
      await assert.rejects(() => backend.call('list_windows', {}), error => {
        assert.ok(['protocol', 'handshake', 'closed'].includes(error.code), `${mode}: ${error.code}`);
        return true;
      });
    } finally { await backend.close(); fixture.cleanup(); }
  }
  const fixture = makeFixture({ mode: 'wrong-id' });
  const backend = createBackend({ env: fixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    await assert.rejects(() => backend.call('list_windows', {}), error => error.code === 'protocol');
  } finally { await backend.close(); fixture.cleanup(); }
});

test('backend enforces action timeout, abort and EOF without replaying input', async () => {
  const { createBackend } = await load();
  const timeoutFixture = makeFixture({ mode: 'stuck' });
  const timeoutBackend = createBackend({ env: timeoutFixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 250 });
  try {
    await assert.rejects(() => timeoutBackend.call('click', { x: 1, y: 1, element_index: 0 }), error => {
      assert.equal(error.code, 'timeout');
      assert.equal(error.uncertain, true);
      return true;
    });
  } finally { await timeoutBackend.close(); timeoutFixture.cleanup(); }

  const abortFixture = makeFixture({ mode: 'stuck' });
  const abortBackend = createBackend({ env: abortFixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 5000 });
  try {
    const controller = new AbortController();
    const pending = abortBackend.call('click', { x: 1, y: 1, element_index: 0 }, controller.signal);
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(() => pending, error => {
      assert.ok(['cancelled', 'interrupted'].includes(error.code));
      assert.equal(error.uncertain, true);
      return true;
    });
    assert.equal(abortFixture.readLog().filter(entry => entry.method === 'tools/call').length, 1);
  } finally { await abortBackend.close(); abortFixture.cleanup(); }

  const eofFixture = makeFixture({ mode: 'exit-on-call' });
  const eofBackend = createBackend({ env: eofFixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    await assert.rejects(() => eofBackend.call('click', { x: 1, y: 1, element_index: 0 }), error => {
      assert.equal(error.uncertain, true);
      assert.ok(['interrupted', 'closed'].includes(error.code));
      return true;
    });
    assert.equal(eofFixture.readLog().filter(entry => entry.method === 'tools/call').length, 1);
  } finally { await eofBackend.close(); eofFixture.cleanup(); }
});

test('an interrupted input releases its lock even while a detached indicator survives', { timeout: 7000 }, async () => {
  const { createBackend } = await load();
  const fixture = makeFixture({ mode: 'detached-indicator' });
  const first = createBackend({ env: fixture.env });
  const next = createBackend({ env: fixture.env });
  const abort = new AbortController();
  try {
    await first.ensureReady();
    const interrupted = assert.rejects(first.call('type_text', { text: 'fixture input' }, abort.signal),
      error => error.code === 'cancelled' && error.uncertain === true);
    const deadline = Date.now() + 2000;
    let indicator;
    while (!(indicator = fixture.readLog().find(entry => entry.event === 'indicator')) && Date.now() < deadline) {
      await delay(10);
    }
    assert.ok(indicator, 'input must reach the helper and launch the indicator');
    await assert.rejects(next.ensureReady(), { code: 'busy' });
    abort.abort();
    await interrupted;
    await first.close();

    // Reacquire the same lock without killing the indicator or replaying the input.
    process.kill(indicator.pid, 0);
    const listed = await next.call('list_windows', {});
    assert.equal(listed.value.windows[0].title, 'Fixture');
    assert.equal(fixture.readLog().filter(entry => entry.params?.name === 'type_text').length, 1);
  } finally {
    abort.abort();
    await Promise.all([first.close(), next.close()]);
    const indicator = fixture.readLog().find(entry => entry.event === 'indicator');
    if (indicator) {
      try { process.kill(indicator.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    fixture.cleanup();
  }
});

test('backend validates unlisted actions and fields before sending them', async () => {
  const { createBackend } = await load();
  const tools = pinnedTools().filter(tool => tool.name !== 'click');
  const fixture = makeFixture({ tools });
  const backend = createBackend({ env: fixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    const caps = await backend.ensureReady();
    assert.equal(caps.supports.snapshotId, false);
    await assert.rejects(() => backend.call('click', { x: 1, y: 1 }), error => error.code === 'unsupported');
    await assert.rejects(() => backend.call('list_windows', { extra: 'nope' }), error => error.code === 'invalid');
    await assert.rejects(() => backend.call('open_shell', {}), error => error.code === 'unsupported');
    assert.equal(fixture.readLog().filter(entry => entry.method === 'tools/call').length, 0);
  } finally { await backend.close(); fixture.cleanup(); }
});

test('backend propagates MCP errors and isError results without raw paths, and validates images', async () => {
  const { createBackend } = await load();
  for (const [mode, code] of [['mcp-error', 'mcp-error']]) {
    const fixture = makeFixture({ mode });
    const backend = createBackend({ env: fixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
    try {
      await assert.rejects(() => backend.call('list_windows', {}), error => {
        assert.equal(error.code, code);
        assert.doesNotMatch(error.message, /\/home\/secret/);
        return true;
      });
    } finally { await backend.close(); fixture.cleanup(); }
  }
  const isErrorFixture = makeFixture({ mode: 'is-error' });
  const isErrorBackend = createBackend({ env: isErrorFixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    const result = await isErrorBackend.call('list_windows', {});
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error, /\/home\/secret/);
  } finally { await isErrorBackend.close(); isErrorFixture.cleanup(); }

  for (const mode of ['bad-image', 'big-image', 'missing-image']) {
    const fixture = makeFixture({ mode });
    const backend = createBackend({ env: fixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
    try {
      await assert.rejects(() => backend.call('screenshot', {}), error => {
        assert.equal(error.code, 'protocol');
        return true;
      });
    } finally { await backend.close(); fixture.cleanup(); }
  }
  const shotFixture = makeFixture();
  const shotBackend = createBackend({ env: shotFixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    const result = await shotBackend.call('screenshot', { format: 'png', max_width: 1920, max_height: 1920, max_bytes: 2097152, raise_window: false });
    assert.equal(result.ok, true);
    assert.equal(result.image.width, 32);
    assert.equal(result.image.height, 32);
    assert.equal(result.image.mimeType, 'image/png');
    assert.ok(result.image.bytes <= 2 * 1024 * 1024);
    assert.equal(result.value.scale, 0.5);
    assert.equal(result.capabilities.tools.includes('screenshot'), true);
  } finally { await shotBackend.close(); shotFixture.cleanup(); }

  const partialFixture = makeFixture({ mode: 'list-partial' });
  const partialBackend = createBackend({ env: partialFixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    const result = await partialBackend.call('list_windows', {});
    assert.equal(result.ok, true);
    assert.equal(result.partial, true);
    assert.equal(result.value.windows.length, 1);
  } finally { await partialBackend.close(); partialFixture.cleanup(); }
});

test('legacy tool schemas expose fewer capabilities than the pinned helper', async () => {
  const { createBackend } = await load();
  const fixture = makeFixture({ mode: 'legacy', tools: legacyTools() });
  const backend = createBackend({ env: fixture.env, startupTimeoutMs: 1500, actionTimeoutMs: 1500 });
  try {
    const caps = await backend.ensureReady();
    assert.equal(caps.legacy, true);
    assert.equal(caps.supports.snapshotId, false);
    assert.equal(caps.supports.targetedDrag, false);
    assert.equal(caps.supports.relativeClick, true);
    const result = await backend.call('get_app_state', { window_id: 11, include_screenshot: false, verbose: false });
    assert.equal(result.ok, true);
    assert.equal(result.value.snapshot_id, undefined);
  } finally { await backend.close(); fixture.cleanup(); }
});
