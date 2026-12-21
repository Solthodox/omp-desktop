'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const loadController = () => import('./plugin/controller.mjs');
const loadTool = () => import('./plugin/tool.mjs');

const PNG = blobSizedPng('computer-use-controller');
const PNG_B64 = PNG.toString('base64');

function caps(legacy = false) {
  const fields = {
    doctor: [], list_apps: [], list_windows: [], focused_window: [],
    get_app_state: ['app_name_or_bundle_identifier', 'window_id', 'pid', 'max_nodes', 'max_depth', 'include_screenshot', 'max_width', 'max_height', 'max_bytes', 'scale', 'format', 'quality', 'verbose'],
    screenshot: ['window_id', 'pid', 'app_id', 'wm_class', 'title', 'raise_window', 'full_screen', 'max_width', 'max_height', 'max_bytes', 'scale', 'format', 'quality'],
    activate_window: ['window_id', 'pid', 'app_id', 'wm_class', 'title'],
    type_text: ['text', 'window_id', 'pid', 'title'],
    press_key: ['key', 'window_id', 'pid', 'title'],
    click: ['element_index', 'role', 'name', 'text', 'states', 'x', 'y', 'button', 'click_count', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title', 'relative', 'delivery'],
    scroll: ['element_index', 'x', 'y', 'direction', 'pages', 'window_id', 'pid', 'app_id', 'wm_class', 'window_title', 'relative', 'delivery'],
    drag: ['start_x', 'start_y', 'end_x', 'end_y', 'delivery'],
    perform_action: ['element_index', 'element_identifier', 'role', 'name', 'text', 'states', 'action'],
    set_value: ['element_index', 'element_identifier', 'role', 'name', 'text', 'states', 'value'],
    move_window: ['window_id', 'pid', 'app_id', 'wm_class', 'title', 'x', 'y'],
    resize_window: ['window_id', 'pid', 'app_id', 'wm_class', 'title', 'width', 'height'],
  };
  if (!legacy) {
    for (const tool of ['click', 'scroll', 'perform_action', 'set_value']) fields[tool].push('snapshot_id');
    for (const tool of ['perform_action', 'set_value']) fields[tool].push('window_id', 'pid', 'app_id', 'wm_class', 'window_title');
    fields.drag.push('window_id', 'pid', 'app_id', 'wm_class', 'window_title');
  }
  const tools = Object.keys(fields);
  return {
    serverName: 'codex-computer-use-linux', version: legacy ? '0.3.1-linux-alpha1' : '0.7.67', legacy,
    tools, fields,
    supports: {
      snapshotId: !legacy,
      relativeClick: true, relativeScroll: true,
      targetedDrag: !legacy, pngScreenshot: true, screenshot: true, getAppState: true,
    },
  };
}

function fakeEnvironment(overrides = {}) {
  const calls = [];
  let created = 0, closed = 0;
  let capabilities = overrides.capabilities || caps(false);
  let focused = overrides.focused !== false;
  let cropFallback = false;
  let pendingCall = null;
  const state = { cropFallback: false, focusError: false, unfocused: false, failNext: null };
  const backend = {
    async ensureReady(signal) {
      if (overrides.startError) throw overrides.startError;
      if (signal?.aborted) { const error = new Error('cancelled'); error.code = 'cancelled'; throw error; }
      return capabilities;
    },
    async call(action, args, signal) {
      calls.push({ action, args: JSON.parse(JSON.stringify(args)) });
      if (overrides.onCall) {
        const custom = await overrides.onCall(action, args, signal, state);
        if (custom !== undefined) return custom;
      }
      if (state.failNext && state.failNext.action === action) {
        const error = state.failNext.error; state.failNext = null; throw error;
      }
      if (action === 'list_windows') {
        return { ok: true, capabilities, value: { backend: 'x11', windows: overrides.windows || [{
          window_id: 11, title: 'Fixture Window', app_id: 'fixture', wm_class: 'Fixture', pid: 222,
          bounds: { x: 0, y: 0, width: 300, height: 200 }, focused: state.unfocused ? false : focused, hidden: false, backend: 'x11',
          terminal: { command: 'secret --flag' },
        }], error: null, permissions_hint: null, note: 'listed' } };
      }
      if (action === 'focused_window') {
        return { ok: true, capabilities, value: {
          backend: 'x11',
          focused_window: state.focusError ? null : { window_id: 11, title: 'Fixture Window', pid: 222, focused: true, bounds: { x: 0, y: 0, width: 300, height: 200 } },
          error: state.focusError ? 'focus query failed' : null, message: 'focused',
        } };
      }
      if (action === 'get_app_state') {
        return { ok: true, capabilities, value: {
          backend: 'x11',
          window_context: args.window_id || args.pid ? { window_id: 11, title: 'Fixture Window', pid: 222, focused: true, bounds: { x: 0, y: 0, width: 300, height: 200 } } : null,
          window_error: null, window_permissions_hint: null,
          accessibility_tree: [
            { index: 0, parent_index: null, depth: 0, object_ref: 'secret-ref', role: 'frame', name: 'Fixture Window', child_count: 1, bounds: { x: 0, y: 0, width: 300, height: 200 }, states: ['focused'], actions: [], value: null, text: null, supports_editable_text: false },
            { index: 1, parent_index: 0, depth: 1, object_ref: 'secret-ref-1', role: 'entry', name: 'Target', child_count: 0, bounds: { x: 10, y: 10, width: 100, height: 30 }, states: [], actions: [{ index: 0, name: 'activate', description: '', keybinding: '' }], value: null, text: { character_count: 0 }, supports_editable_text: true },
          ],
          accessibility_tree_raw_count: 2, accessibility_tree_truncated: false, tree_scoped: true,
          ...(!capabilities.legacy && capabilities.supports.snapshotId ? { snapshot_id: 'snap-1' } : {}),
          accessibility_error: null, readiness: { can_build_accessibility_tree: true },
          message: 'Read /home/secret/file', diagnostics: { secret: 'x' },
          ...state.axOverride,
        } };
      }
      if (action === 'screenshot') {
        const cropped = Boolean(args.window_id);
        return { ok: true, capabilities, helper: { path: '/trusted/helper', source: 'override' }, image: { data: PNG_B64, mimeType: 'image/png', width: 32, height: 32, bytes: PNG.length },
          value: {
            width: 32, height: 32, coordinate_width: 64, coordinate_height: 64, scale: 0.5, resized: true,
            format: 'png', source: 'x11', bytes: PNG.length, original_bytes: PNG.length, max_bytes: 2097152,
            cropped_to_window: cropped ? !state.cropFallback : false,
            window_title: cropped ? 'Fixture Window' : null,
            ...(cropped && state.cropFallback ? { cropped_to_window: false } : {}),
          } };
      }
      if (action === 'doctor') {
        return { ok: true, capabilities, helper: { path: '/trusted/helper', source: 'override' }, value: {
          platform: { os: 'linux', arch: 'x64', xdg_session_type: 'x11', display: ':99', xauthority: '/home/secret/xauth' },
          readiness: { can_build_accessibility_tree: true, can_query_windows: true, can_focus_windows: false, can_send_development_input: true, can_capture_screenshots: false, screenshot_capture_status: 'unavailable', blockers: ['/home/secret/blocker command=/bin/secret'] },
        } };
      }
      if (action === 'list_apps') {
        return { ok: true, capabilities, value: { apps: [{ name: 'Fixture', pid: 222, command: '/usr/bin/secret --token x' }], accessible_apps: [{ name: 'Fixture', pid: 222, role: 'application', object_ref: 'secret-ref' }], accessibility_error: null, note: 'listed' } };
      }
      return { ok: true, capabilities, value: { ok: true, implemented: true, action, message: 'done /home/secret', received: { text: 'secret typed text' } } };
    },
    async close() { closed += 1; },
  };
  const factory = () => {
    created += 1;
    return backend;
  };
  return { backend, factory, calls, state, get created() { return created; }, get closed() { return closed; } };
}

async function harness({ confirm = async () => true, backendOverrides = {}, guard = null, probe = null, combinedConsent = false, sessionConsent = null } = {}) {
  const { createTurnController } = await loadController();
  const env = fakeEnvironment(backendOverrides);
  const dialogs = [], states = [];
  const controller = createTurnController({
    env: {},
    createBackend: env.factory,
    probeBackend: probe || (async () => ({ status: 'ready', readiness: {}, limitations: [], helper: { path: '/trusted/helper', source: 'override' }, server: { name: 'codex-computer-use-linux', version: '0.7.67' } })),
    confirm: async (dialog, meta) => { dialogs.push({ ...dialog, meta }); return confirm(dialog, meta); },
    status: event => states.push(event),
    guard,
    ...(combinedConsent ? { combinedConsent: true, sessionConsent } : {}),
  });
  const ctx = { agentKind: 'main', mode: 'rpc' };
  let currentEpoch = 1, currentSessionId = 'sess-1';
  const execute = (params, extra = {}) => controller.execute({
    callId: extra.callId || `call-${Math.random().toString(16).slice(2)}`,
    epoch: extra.epoch ?? currentEpoch,
    sessionId: extra.sessionId ?? currentSessionId,
    action: params.action,
    params,
    signal: extra.signal,
    context: ctx,
  });
  const begin = (epoch = 1, sessionId = 'sess-1') => {
    currentEpoch = epoch; currentSessionId = sessionId;
    return controller.beginTurn({ epoch, sessionId, mode: 'rpc', agentKind: 'main', context: ctx });
  };
  return { controller, env, dialogs, states, execute, begin, ctx };
}

function parseText(result) {
  const block = result.content.find(item => item.type === 'text');
  assert.ok(block, 'expected a text content block');
  return block.text;
}

test('named AX lookup binds only the unique exact control and fails closed on incomplete or ambiguous trees', async () => {
  const { controller, env, execute, begin } = await harness({ confirm: () => true });
  try {
    begin();
    await execute({ action: 'list_windows' });
    const check = () => execute({ action: 'get_app_state', window_id: 11, target_name: ' ＴＡＲＧＥＴ ' });
    const result = await check();
    const text = parseText(result);
    assert.equal(result.isError, undefined, text);
    const data = JSON.parse(text.slice(text.indexOf('\n') + 1));
    assert.deepEqual(data.accessibility_tree, [{ index: 1, role: 'entry', name: 'Target', states: [], actions: ['activate'] }]);
    assert.equal(Object.hasOwn(env.calls.find(call => call.action === 'get_app_state').args, 'target_name'), false);
    const hidden = await execute({ action: 'click', observation_id: data.observation_id, element_index: 0 });
    assert.equal(hidden.isError, true);
    for (const override of [
      { accessibility_tree_truncated: true },
      { snapshot_id: null },
      { tree_scoped: false },
      { accessibility_tree: [{ index: 1, name: 'Target' }, { index: 1, name: 'Other' }] },
      { accessibility_tree: [{ index: 1, name: 'Target' }, { index: 2, name: 'target' }] },
    ]) {
      env.state.axOverride = override;
      assert.equal((await check()).isError, true);
    }
    assert.equal((await execute({ action: 'click', observation_id: data.observation_id, element_index: 1 })).isError, true);
    assert.equal(env.calls.some(call => call.action === 'click'), false);
  } finally { await controller.close(); }
});

test('first observation asks screen consent, caches denial, and read actions never raise or mutate', async () => {
  let allow = false;
  const { controller, env, dialogs, execute, begin } = await harness({ confirm: () => allow });
  try {
    begin(1);
    const denied = await execute({ action: 'list_windows' });
    assert.equal(denied.isError, true);
    assert.match(parseText(denied), /declined/);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].title, 'Allow Linux screen access?');
    assert.equal(dialogs[0].buttons[0], 'Cancel');
    assert.equal(dialogs[0].defaultId, 0);
    assert.match(dialogs[0].message, /reach the model/);
    assert.equal(env.created, 0);
    const deniedAgain = await execute({ action: 'screenshot' });
    assert.equal(deniedAgain.isError, true);
    assert.equal(dialogs.length, 1, 'a turn denial is cached without re-prompting');
    assert.equal(env.calls.length, 0);

    allow = true;
    begin(2);
    const observed = await execute({ action: 'list_windows' });
    assert.equal(observed.isError, undefined);
    assert.equal(dialogs.length, 2, 'a new turn asks again');
    const listArgs = env.calls.find(call => call.action === 'list_windows').args;
    assert.deepEqual(listArgs, {});
    const text = parseText(observed);
    assert.match(text, /Untrusted desktop data/);
    assert.doesNotMatch(text, /secret --flag/);
    assert.doesNotMatch(text, /secret-ref/);

    const ax = await execute({ action: 'get_app_state', window_id: 11, max_nodes: 100, max_depth: 8 });
    assert.equal(ax.isError, undefined);
    const axCall = env.calls.find(call => call.action === 'get_app_state');
    assert.equal(axCall.args.include_screenshot, false);
    assert.equal(axCall.args.verbose, false);
    assert.equal(axCall.args.max_nodes, 100);
    assert.equal(axCall.args.max_depth, 8);
    const axText = parseText(ax);
    assert.doesNotMatch(axText, /secret-ref|\/home\/secret|diagnostics/);
    assert.doesNotMatch(axText, new RegExp(PNG_B64.slice(0, 24)));

    const shot = await execute({ action: 'screenshot' });
    assert.equal(shot.isError, undefined);
    const shotCall = env.calls.find(call => call.action === 'screenshot');
    assert.equal(shotCall.args.raise_window, false);
    assert.equal(shotCall.args.format, 'png');
    assert.equal(shotCall.args.window_id, undefined);
    const image = shot.content.find(item => item.type === 'image');
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.data, PNG_B64);
    const captionText = parseText(shot);
    assert.doesNotMatch(captionText, new RegExp(PNG_B64.slice(0, 24)), 'base64 must never appear in text');
    const caption = JSON.parse(captionText.split('\n')[1]);
    assert.equal(caption.observation_id.startsWith('obs-'), true);
    assert.equal(caption.scale, 0.5);
    assert.equal(caption.coordinate_width, 64);
    assert.equal(caption.cropped_to_window, false);
  } finally { await controller.close(); }
});

test('control consent names action and target, denial is cached, and element actions are bound to the latest observation', async () => {
  let controlAllow = false;
  const { controller, env, dialogs, execute, begin } = await harness({
    confirm: dialog => dialog.kind === 'observation' ? true : controlAllow,
  });
  try {
    begin(1);
    await execute({ action: 'list_windows' });
    await execute({ action: 'get_app_state', window_id: 11 });
    const before = parseText(await execute({ action: 'get_app_state', window_id: 11 }));
    const observationId = before.match(/"observation_id":"(obs-\d+)"/)[1];
    const denied = await execute({ action: 'perform_action', observation_id: observationId, element_index: 1, element_action: 'click' });
    assert.equal(denied.isError, true);
    assert.match(parseText(denied), /Computer control was declined/);
    const controlDialog = dialogs.find(dialog => dialog.kind === 'control');
    assert.equal(controlDialog.title, 'Allow Linux computer control?');
    assert.match(controlDialog.message, /perform accessibility action/);
    assert.match(controlDialog.message, /Fixture Window/);
    assert.match(controlDialog.message, /pointer/);
    assert.match(controlDialog.message, /focus/);
    assert.equal(env.calls.filter(call => call.action === 'perform_action').length, 0);
    const dialogsBefore = dialogs.length;
    const deniedAgain = await execute({ action: 'set_value', observation_id: observationId, element_index: 1, value: 'OMP-CU-42' });
    assert.equal(deniedAgain.isError, true);
    assert.equal(dialogs.length, dialogsBefore, 'control denial is cached for the turn');
    assert.equal(env.calls.filter(call => call.action === 'set_value').length, 0);

    controlAllow = true;
    begin(2);
    await execute({ action: 'list_windows' });
    const ax = parseText(await execute({ action: 'get_app_state', window_id: 11 }));
    const obs2 = ax.match(/"observation_id":"(obs-\d+)"/)[1];
    const allowed = await execute({ action: 'set_value', observation_id: obs2, element_index: 1, value: 'OMP-CU-42' });
    assert.equal(allowed.isError, undefined);
    const setCall = env.calls.find(call => call.action === 'set_value');
    assert.equal(setCall.args.element_index, 1);
    assert.equal(setCall.args.value, 'OMP-CU-42');
    assert.equal(setCall.args.window_id, 11);
    assert.equal(setCall.args.snapshot_id, 'snap-1');
    assert.equal(JSON.stringify(env.calls).includes('secret typed text'), false);
    const action = await execute({ action: 'perform_action', observation_id: obs2, element_index: 1, element_action: 'click' });
    assert.equal(action.isError, true, 'a mutation invalidates the observation');
    assert.equal(env.calls.filter(call => call.action === 'perform_action').length, 0);
    await execute({ action: 'list_windows' });
    env.state.unfocused = true;
    const stale = await execute({ action: 'press_key', window_id: 11, key: 'Enter' });
    assert.equal(stale.isError, true);
    assert.equal(env.calls.filter(call => call.action === 'press_key').length, 0);
  } finally { await controller.close(); }
});

test('coordinate input converts image pixels once, requires a fresh screenshot, and refuses fallback crops', async () => {
  const dialogs = [];
  const { controller, env, execute, begin } = await harness();
  try {
    begin(1);
    await execute({ action: 'list_windows' });
    const shot = await execute({ action: 'screenshot' });
    const shotText = parseText(shot).split('\n')[1];
    const obs = JSON.parse(shotText).observation_id;
    const outside = await execute({ action: 'click', observation_id: obs, x: 500, y: 10 });
    assert.equal(outside.isError, true);
    assert.match(parseText(outside), /outside/);
    assert.equal(env.calls.filter(call => call.action === 'click').length, 0);
    const desktopClick = await execute({ action: 'click', observation_id: obs, x: 10, y: 8, button: 'left', click_count: 1 });
    assert.equal(desktopClick.isError, undefined);
    const clickCall = env.calls.find(call => call.action === 'click');
    assert.equal(clickCall.args.x, 20);
    assert.equal(clickCall.args.y, 16);
    assert.equal(clickCall.args.window_id, undefined);

    await execute({ action: 'list_windows' });
    const windowShot = await execute({ action: 'screenshot', window_id: 11 });
    const windowCall = env.calls.filter(call => call.action === 'screenshot').at(-1);
    assert.equal(windowCall.args.raise_window, false);
    assert.equal(windowCall.args.full_screen, false);
    const windowObs = JSON.parse(parseText(windowShot).split('\n')[1]).observation_id;
    const windowClick = await execute({ action: 'click', observation_id: windowObs, x: 10, y: 10 });
    assert.equal(windowClick.isError, undefined);
    const targetClick = env.calls.filter(call => call.action === 'click').at(-1);
    assert.equal(targetClick.args.x, 20);
    assert.equal(targetClick.args.y, 20);
    assert.equal(targetClick.args.window_id, 11);
    assert.equal(targetClick.args.relative, true);

    await execute({ action: 'list_windows' });
    const oldShot = await execute({ action: 'screenshot' });
    const oldObs = JSON.parse(parseText(oldShot).split('\n')[1]).observation_id;
    await execute({ action: 'get_app_state', window_id: 11 });
    const stale = await execute({ action: 'click', observation_id: oldObs, x: 1, y: 1 });
    assert.equal(stale.isError, true);
    assert.match(parseText(stale), /fresh screenshot|observation_id/i);

    await execute({ action: 'list_windows' });
    env.state.cropFallback = true;
    const crop = await execute({ action: 'screenshot', window_id: 11 });
    assert.equal(crop.isError, true);
    assert.match(parseText(crop), /crop/);
    assert.equal(crop.content.some(item => item.type === 'image'), false, 'unconfirmed crop pixels must not be forwarded');
    assert.equal(env.calls.filter(call => call.action === 'click').length, 2);
  } finally { await controller.close(); }
});

test('legacy helpers omit snapshot_id, reject window-targeted drag and allow whole-desktop drag only with verification', async () => {
  let messages = [];
  const { controller, env, execute, begin } = await harness({
    backendOverrides: { capabilities: caps(true) },
    confirm: async dialog => { messages.push(dialog); return true; },
  });
  try {
    begin(1);
    await execute({ action: 'list_windows' });
    await execute({ action: 'focused_window' });
    const ax = parseText(await execute({ action: 'get_app_state', window_id: 11 }));
    const obs = ax.match(/"observation_id":"(obs-\d+)"/)[1];
    assert.match(ax, /"snapshot_bound":false/);
    const action = await execute({ action: 'perform_action', observation_id: obs, element_index: 1 });
    assert.equal(action.isError, undefined);
    const call = env.calls.filter(item => item.action === 'perform_action').at(-1);
    assert.equal(Object.hasOwn(call.args, 'snapshot_id'), false);
    assert.equal(Object.hasOwn(call.args, 'window_id'), false);

    await execute({ action: 'list_windows' });
    await execute({ action: 'focused_window' });
    const shot = await execute({ action: 'screenshot' });
    const shotObs = JSON.parse(parseText(shot).split('\n')[1]).observation_id;
    const targeted = await execute({ action: 'drag', observation_id: shotObs, start_x: 1, start_y: 1, end_x: 2, end_y: 2, window_id: 11 });
    assert.equal(targeted.isError, true);
    assert.match(parseText(targeted), /whole-desktop drag only/);
    const drag = await execute({ action: 'drag', observation_id: shotObs, start_x: 2, start_y: 2, end_x: 10, end_y: 10 });
    assert.equal(drag.isError, undefined);
    const dragCall = env.calls.filter(item => item.action === 'drag').at(-1);
    assert.equal(Object.hasOwn(dragCall.args, 'window_id'), false);
    assert.equal(dragCall.args.start_x, 4);
    assert.equal(dragCall.args.end_y, 20);
    const control = messages.filter(item => item.kind === 'control').at(-1);
    assert.match(control.message, /whole-desktop control/);
    assert.equal(env.calls.filter(item => item.action === 'focused_window').length >= 2, true);

    await execute({ action: 'list_windows' });
    await execute({ action: 'focused_window' });
    const secondShot = await execute({ action: 'screenshot' });
    const secondObs = JSON.parse(parseText(secondShot).split('\n')[1]).observation_id;
    env.state.focusError = true;
    const noFocus = await execute({ action: 'drag', observation_id: secondObs, start_x: 1, start_y: 1, end_x: 2, end_y: 2 });
    assert.equal(noFocus.isError, true);
    assert.equal(env.calls.filter(item => item.action === 'drag').length, 1);
  } finally { await controller.close(); }
});

test('unlisted actions, extra fields and unsupported targeting are refused before dispatch', async () => {
  const { controller, env, execute, begin } = await harness({ backendOverrides: { capabilities: { ...caps(false), tools: caps(false).tools.filter(name => name !== 'drag') } } });
  try {
    const tool = await loadTool();
    assert.equal(tool.validateToolParams({ action: 'click', x: 1, y: 2, extra: 3 }).ok, false);
    assert.equal(tool.validateToolParams({ action: 'nope' }).ok, false);
    assert.equal(tool.validateToolParams({ action: 'type_text', window_id: 1, text: 'x'.repeat(5000) }).ok, false);
    assert.equal(tool.validateToolParams({ action: 'click', x: Number.NaN, y: 1 }).ok, false);
    assert.equal(tool.validateToolParams({ action: 'move_window', window_id: 1, x: 1.5, y: 2 }).ok, false);
    assert.equal(tool.validateToolParams({ action: 'perform_action', observation_id: 'obs-1', element_index: 1, action: 'x' }).ok, false);
    begin(1);
    await execute({ action: 'list_windows' });
    const shot = await execute({ action: 'screenshot' });
    const obs = JSON.parse(parseText(shot).split('\n')[1]).observation_id;
    const refused = await execute({ action: 'drag', observation_id: obs, start_x: 1, start_y: 1, end_x: 2, end_y: 2 });
    assert.equal(refused.isError, true);
    assert.match(parseText(refused), /does not offer drag|not offer drag/);
    assert.equal(env.calls.filter(item => item.action === 'drag').length, 0);
    const extra = await execute({ action: 'click', observation_id: obs, x: 1, y: 1, bogus: true });
    assert.equal(extra.isError, true);
  } finally { await controller.close(); }
});

test('concurrent calls, stop, late approvals, stale epochs and interruption never replay input', async () => {
  // Cancelled consent leaves late approval inert and revokes the turn.
  let resolveConsent;
  const consent = { handler: () => true };
  const h1 = await harness({ confirm: dialog => dialog.kind === 'observation' ? true : new Promise(resolve => { resolveConsent = resolve; }) });
  try {
    h1.begin(1);
    await h1.execute({ action: 'list_windows' });
    await h1.execute({ action: 'get_app_state', window_id: 11 });
    const axText = parseText(await h1.execute({ action: 'get_app_state', window_id: 11 }));
    const obs = axText.match(/"observation_id":"(obs-\d+)"/)[1];
    const pending = h1.execute({ action: 'type_text', window_id: 11, text: 'OMP-CU-42' });
    await new Promise(resolve => setTimeout(resolve, 20));
    await h1.controller.stop();
    resolveConsent(true);
    const late = await pending;
    assert.equal(late.isError, true);
    assert.equal(h1.env.calls.filter(call => call.action === 'type_text').length, 0, 'late approval must not dispatch');
    assert.equal(h1.states.at(-1).state, 'stopped');
    const blocked = await h1.execute({ action: 'list_windows' });
    assert.equal(blocked.isError, true);
    assert.match(parseText(blocked), /stopped/);
    void obs;
  } finally { await h1.controller.close(); }

  // Concurrent call refused while one observation is pending.
  let releasePending;
  const h2 = await harness({
    confirm: async () => true,
    backendOverrides: {
      onCall: async (action, args) => {
        if (action === 'get_app_state') return new Promise(resolve => { releasePending = () => resolve({ ok: true, capabilities: caps(false), value: { backend: 'x11', window_context: { window_id: 11, title: 'Fixture Window', pid: 222, focused: true }, accessibility_tree: [{ index: 0, role: 'frame', name: 'Fixture' }], accessibility_tree_raw_count: 1, message: '' } }); });
        return undefined;
      },
    },
  });
  try {
    h2.begin(1);
    await h2.execute({ action: 'list_windows' });
    const first = h2.execute({ action: 'get_app_state', window_id: 11 });
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = await h2.execute({ action: 'get_app_state', window_id: 11 });
    assert.equal(second.isError, true);
    assert.match(parseText(second), /already running/);
    releasePending();
    await first;
    const lateTurn = h2.execute({ action: 'list_windows' });
    h2.begin(2);
    const stale = await lateTurn;
    assert.equal(stale.isError, true);
    assert.equal(h2.dialogs.filter(item => item.title === 'Allow Linux screen access?').length, 1);
    const nextTurn = await h2.execute({ action: 'list_windows' });
    assert.equal(h2.dialogs.filter(item => item.title === 'Allow Linux screen access?').length, 2,
      `a new turn asks for screen access again: ${parseText(nextTurn)}`);
  } finally { await h2.controller.close(); }

  // Abort during dispatched input reports an unknown outcome and never replays.
  let clickStarted = 0;
  const h3 = await harness({
    confirm: async () => true,
    backendOverrides: {
      onCall: async (action, args, signal) => {
        if (action !== 'click') return undefined;
        clickStarted += 1;
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => { const error = new Error('action aborted'); error.code = 'cancelled'; error.uncertain = true; reject(error); }, { once: true });
        });
      },
    },
  });
  try {
    h3.begin(1);
    await h3.execute({ action: 'list_windows' });
    const shot = await h3.execute({ action: 'screenshot' });
    const obs = JSON.parse(parseText(shot).split('\n')[1]).observation_id;
    const controller = new AbortController();
    const pending = h3.execute({ action: 'click', observation_id: obs, x: 5, y: 5 }, { signal: controller.signal });
    await new Promise(resolve => setTimeout(resolve, 30));
    controller.abort();
    const result = await pending;
    assert.equal(result.isError, true);
    assert.match(parseText(result), /outcome is unknown/);
    assert.equal(clickStarted, 1);
    assert.equal(h3.env.calls.filter(call => call.action === 'click').length, 1);
    assert.equal(h3.states.at(-1).state, 'stopped');
    const blocked = await h3.execute({ action: 'list_windows' });
    assert.equal(blocked.isError, true);
  } finally { await h3.controller.close(); }

  // Guard revocation before dispatch and no dispatch on stale target focus.
  let guardAllow = true;
  const h4 = await harness({
    confirm: async () => true,
    guard: () => guardAllow,
    backendOverrides: { focused: false },
  });
  try {
    h4.begin(1);
    await h4.execute({ action: 'list_windows' });
    await h4.execute({ action: 'get_app_state', window_id: 11 });
    const obsText = parseText(await h4.execute({ action: 'get_app_state', window_id: 11 }));
    const obs = obsText.match(/"observation_id":"(obs-\d+)"/)[1];
    guardAllow = false;
    const blocked = await h4.execute({ action: 'set_value', observation_id: obs, element_index: 1, value: 'x' });
    assert.equal(blocked.isError, true);
    assert.equal(h4.env.calls.filter(call => call.action === 'set_value').length, 0);
    assert.equal(h4.states.at(-1).state, 'stopped');
  } finally { await h4.controller.close(); }
});

test('doctor and list_apps strip command lines, raw paths and environment details; probe reuses cached diagnostics', async () => {
  let probes = 0;
  const { controller, execute, begin } = await harness({
    probe: async () => { probes += 1; return { status: 'ready', readiness: { accessibility: { state: 'ready', message: 'ok' } }, limitations: ['limited'], helper: { path: '/trusted/helper', source: 'override' }, server: { name: 'codex-computer-use-linux', version: '0.7.67' } }; },
  });
  try {
    begin(1);
    const doctor = await execute({ action: 'doctor' });
    const text = parseText(doctor);
    assert.doesNotMatch(text, /\/home\/secret|command=|\/bin\/secret/);
    assert.match(text, /readiness/);
    assert.match(text, /limitations/);
    const apps = parseText(await execute({ action: 'list_apps' }));
    assert.doesNotMatch(apps, /secret|token/);
    await execute({ action: 'list_windows' });
    await execute({ action: 'screenshot' });
    const cached = await controller.probe();
    assert.equal(cached.busy, true);
    assert.equal(probes, 0, 'probe reuses the active backend state instead of spawning a second helper');
  } finally { await controller.close(); }
});

test('Desktop combined session consent asks once, covers observation and control, and Stop/revoke revoke it', async () => {
  let allow = true;
  const session = { granted: false, grants: 0, revokes: 0 };
  const sessionConsent = {
    isGranted: () => session.granted,
    grant: () => { session.granted = true; session.grants += 1; },
    revoke: () => { session.granted = false; session.revokes += 1; },
  };
  const h = await harness({ confirm: () => allow, combinedConsent: true, sessionConsent });
  try {
    h.begin(1);
    allow = false;
    const denied = await h.execute({ action: 'list_windows' });
    assert.equal(denied.isError, true);
    assert.match(parseText(denied), /declined for this Desktop session/);
    assert.equal(h.dialogs.length, 1);
    assert.equal(h.dialogs[0].kind, 'session');
    assert.equal(h.dialogs[0].title, 'Allow Linux Computer Use for this Desktop session?');
    assert.deepEqual(h.dialogs[0].buttons, ['Cancel', 'Allow for this session']);
    assert.equal(h.dialogs[0].defaultId, 0);
    assert.equal(session.grants, 0);
    assert.equal(h.env.created, 0);

    allow = true;
    h.begin(2);
    assert.equal((await h.execute({ action: 'list_windows' })).isError, undefined);
    assert.equal(h.dialogs.length, 2, 'first allowed request asks once');
    assert.equal(session.granted, true);
    assert.equal(session.grants, 1);
    await h.execute({ action: 'get_app_state', window_id: 11 });
    const axText = parseText(await h.execute({ action: 'get_app_state', window_id: 11 }));
    const observationId = axText.match(/"observation_id":"(obs-\d+)"/)[1];
    const acted = await h.execute({ action: 'perform_action', observation_id: observationId, element_index: 1, element_action: 'click' });
    assert.equal(acted.isError, undefined);
    assert.equal(h.dialogs.length, 2, 'session grant covers control without another dialog');

    h.begin(3);
    await h.execute({ action: 'list_windows' });
    await h.execute({ action: 'get_app_state', window_id: 11 });
    const axText2 = parseText(await h.execute({ action: 'get_app_state', window_id: 11 }));
    const observationId2 = axText2.match(/"observation_id":"(obs-\d+)"/)[1];
    const set = await h.execute({ action: 'set_value', observation_id: observationId2, element_index: 1, value: 'SESSION-VALUE' });
    assert.equal(set.isError, undefined);
    assert.equal(h.dialogs.length, 2, 'new turn reuses the app-session grant');

    await h.controller.stop('stopped');
    assert.equal(session.granted, false);
    assert.ok(session.revokes >= 1);
    assert.equal(h.states.at(-1).state, 'stopped');

    h.begin(4);
    await h.execute({ action: 'list_windows' });
    assert.equal(h.dialogs.length, 3, 'Stop revokes the session grant and asks again');
    assert.equal(session.granted, true);
    await h.controller.revokeConsent('session stopped');
    assert.equal(session.granted, false);
  } finally { await h.controller.close(); }
});

test('a legacy helper without screenshot capability refuses screenshot before dispatch', async () => {
  const legacyCaps = caps(true);
  legacyCaps.tools = legacyCaps.tools.filter(tool => tool !== 'screenshot');
  delete legacyCaps.fields.screenshot;
  legacyCaps.supports.screenshot = false;
  const h = await harness({ backendOverrides: { capabilities: legacyCaps } });
  try {
    h.begin(1);
    const listed = await h.execute({ action: 'list_windows' });
    assert.equal(listed.isError, undefined);
    const shot = await h.execute({ action: 'screenshot' });
    assert.equal(shot.isError, true);
    assert.match(parseText(shot), /does not offer screenshot/);
    assert.equal(h.env.calls.some(call => call.action === 'screenshot'), false);
  } finally { await h.controller.close(); }
});
