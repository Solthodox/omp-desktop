'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const ALLOWED_STATES = new Set(['off', 'unavailable', 'ready', 'observing', 'controlling', 'stopped']);
const ALLOWED_INBOUND = new Set(['ready', 'begin', 'call', 'cancel', 'end']);
const MAX_WRITERS = 16;

function safeText(value, limit = 240) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textRefusal(message, limit = 400) {
  return {
    content: [{ type: 'text', text: `Linux Computer Use refused: ${safeText(message, limit) || 'request was not permitted.'}` }],
    isError: true,
  };
}

function textError(message, limit = 400) {
  return {
    content: [{ type: 'text', text: `Linux Computer Use error: ${safeText(message, limit) || 'request failed.'}` }],
    isError: true,
  };
}

function resolvePluginDir(pluginDir) {
  if (typeof pluginDir === 'string' && path.isAbsolute(pluginDir)) return pluginDir;
  const local = path.join(__dirname, 'plugin');
  if (String(__dirname).includes('app.asar') && process.resourcesPath) {
    const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop', 'features', 'computer-use', 'plugin');
    if (fs.existsSync(path.join(unpacked, 'controller.mjs'))) return unpacked;
  }
  return local;
}

function loadModules(pluginDir) {
  const dir = resolvePluginDir(pluginDir);
  return Promise.all([
    import(pathToFileURL(path.join(dir, 'backend.mjs')).href),
    import(pathToFileURL(path.join(dir, 'controller.mjs')).href),
    import(pathToFileURL(path.join(dir, 'annotation.mjs')).href).catch(() => null),
  ]).then(([backend, controller, annotation]) => ({
    probeBackend: backend.probeBackend,
    createBackend: backend.createBackend,
    resolveHelper: backend.resolveHelper,
    sanitizeMessage: backend.sanitizeMessage,
    createTurnController: controller.createTurnController,
    validateAnnotationParams: typeof annotation?.validateAnnotationParams === 'function' ?
      annotation.validateAnnotationParams : null,
  }));
}

function snapshotDisplays(screen) {
  if (!screen || typeof screen.getAllDisplays !== 'function') return null;
  try {
    const displays = screen.getAllDisplays().map(display => {
      const bounds = display?.bounds;
      if (!bounds || !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y) ||
          !(bounds.width > 0) || !(bounds.height > 0)) return null;
      const workArea = display.workArea && Number.isFinite(display.workArea.x) && Number.isFinite(display.workArea.y) &&
        display.workArea.width > 0 && display.workArea.height > 0 ? {
        x: display.workArea.x, y: display.workArea.y,
        width: display.workArea.width, height: display.workArea.height,
      } : { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
      return {
        id: Number.isSafeInteger(display.id) ? display.id : displaysFallbackId(display),
        bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        workArea,
        scaleFactor: Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1,
        rotation: Number.isFinite(display.rotation) ? display.rotation : 0,
      };
    }).filter(Boolean);
    if (!displays.length) return null;
    return displays.sort((a, b) => a.id - b.id || a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
  } catch { return null; }
}
function displaysFallbackId(display) {
  return Math.round((display?.bounds?.x || 0) * 1000 + (display?.bounds?.y || 0));
}

function layoutSignature(displays) {
  if (!Array.isArray(displays)) return '';
  return JSON.stringify(displays.map(display => [display.id, display.bounds, display.workArea, display.scaleFactor, display.rotation]));
}

function rectEqual(a, b) {
  return Boolean(a && b) && Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 &&
    Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;
}
function unionRect(rects) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const rect of rects) {
    left = Math.min(left, rect.x); top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width); bottom = Math.max(bottom, rect.y + rect.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}
function matchDisplaySpace(rects, target) {
  const singles = [];
  for (let index = 0; index < rects.length; index += 1) {
    if (rectEqual(rects[index], target)) singles.push(index);
  }
  const union = unionRect(rects);
  const unionMatches = rectEqual(union, target);
  if (singles.length > 1 && rects.length > 1) return { ambiguous: true };
  if (singles.length === 1 && unionMatches && rects.length > 1) {
    const only = singles[0];
    const others = rects.filter((_, index) => index !== only);
    if (!rectEqual(rects[only], unionRect(others))) return { ambiguous: true };
  }
  if (singles.length === 1) return { indices: singles, union: false };
  if (unionMatches) return { indices: rects.map((_, index) => index), union: true };
  return null;
}
function pointInRect(point, rect) {
  return point.x >= rect.x - 0.5 && point.x <= rect.x + rect.width + 0.5 &&
    point.y >= rect.y - 0.5 && point.y <= rect.y + rect.height + 0.5;
}
function clipSegmentToRect(a, b, width, height) {
  let t0 = 0, t1 = 1;
  const dx = b.x - a.x, dy = b.y - a.y;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (clip(-dx, a.x) && clip(dx, width - a.x) && clip(-dy, a.y) && clip(dy, height - a.y)) {
    const start = { x: a.x + t0 * dx, y: a.y + t0 * dy };
    const end = { x: a.x + t1 * dx, y: a.y + t1 * dy };
    if (Math.hypot(end.x - start.x, end.y - start.y) < 0.25) return null;
    return [start, end];
  }
  return null;
}
function samePoint(a, b) { return Math.abs(a.x - b.x) < 0.05 && Math.abs(a.y - b.y) < 0.05; }

function projectAnnotationScene({ displays, image, marks }) {
  if (!Array.isArray(displays) || !displays.length) {
    return { ok: false, error: 'No current display layout is available for screen ink. Take a fresh screenshot and try again.' };
  }
  if (!image || image.relative === true || image.relative === undefined && image.windowId != null) {
    return { ok: false, error: 'Window screenshots are relative and cannot anchor screen ink. Take a full-desktop screenshot without window_id.' };
  }
  const { coordinateWidth, coordinateHeight, scale, originX = 0, originY = 0 } = image;
  if (!Number.isInteger(coordinateWidth) || coordinateWidth <= 0 || coordinateWidth > 16384 ||
      !Number.isInteger(coordinateHeight) || coordinateHeight <= 0 || coordinateHeight > 16384 ||
      typeof scale !== 'number' || !(scale > 0 && scale <= 1) ||
      !Number.isFinite(originX) || !Number.isFinite(originY) || !Array.isArray(marks) || !marks.length) {
    return { ok: false, error: 'The screenshot bounds are incomplete. Take a fresh full-desktop screenshot without window_id.' };
  }
  if (displays.length > 1 && new Set(displays.map(display => display.scaleFactor)).size > 1) {
    return { ok: false, error: 'Screen ink does not support mixed-DPI display layouts. Use one display scale and take a fresh screenshot.' };
  }
  const target = { x: originX, y: originY, width: coordinateWidth, height: coordinateHeight };
  const logicalRects = displays.map(display => display.bounds);
  const physicalRects = displays.map(display => ({
    x: display.bounds.x * display.scaleFactor, y: display.bounds.y * display.scaleFactor,
    width: display.bounds.width * display.scaleFactor, height: display.bounds.height * display.scaleFactor,
  }));
  const logical = matchDisplaySpace(logicalRects, target);
  const physical = matchDisplaySpace(physicalRects, target);
  if ((logical && logical.ambiguous) || (physical && physical.ambiguous)) {
    return { ok: false, error: 'The screenshot does not identify a unique display. Arrange the displays clearly and take a fresh screenshot.' };
  }
  if (!logical && !physical) {
    return { ok: false, error: 'The screenshot does not match the current display layout. Take a fresh screenshot and try again.' };
  }
  const uniform = displays.every(display => display.scaleFactor === 1);
  if (logical && physical && !uniform) {
    return { ok: false, error: 'The screenshot coordinate space is ambiguous for this display layout. Take a fresh screenshot.' };
  }
  const usePhysical = Boolean(physical && !logical);
  const match = usePhysical ? physical : logical;
  const rects = usePhysical ? physicalRects : logicalRects;
  const matched = match.indices.map(index => ({ display: displays[index], rect: rects[index] }));
  const localWidth = display => display.bounds.width;
  const localHeight = display => display.bounds.height;
  const toLocal = (point, display, rect) => usePhysical
    ? { x: (point.x - rect.x) / display.scaleFactor, y: (point.y - rect.y) / display.scaleFactor }
    : { x: point.x - display.bounds.x, y: point.y - display.bounds.y };
  for (const mark of marks) {
    for (const point of mark.points) {
      if (!matched.some(({ rect }) => pointInRect(point, rect))) {
        return { ok: false, error: 'The drawing extends outside the captured displays. Take a fresh screenshot and try again.' };
      }
    }
  }
  const result = [];
  let totalMarks = 0;
  for (const { display, rect } of matched) {
    const width = localWidth(display), height = localHeight(display);
    if (!(width > 0) || !(height > 0)) continue;
    const localMarks = [];
    for (const mark of marks) {
      const points = mark.points.map(point => toLocal(point, display, rect));
      if (mark.kind === 'pointer' || mark.kind === 'note') {
        const point = points[0];
        if (!pointInRect(point, { x: 0, y: 0, width, height })) continue;
        const clamped = { x: Math.min(width, Math.max(0, point.x)), y: Math.min(height, Math.max(0, point.y)) };
        localMarks.push({ kind: mark.kind, color: mark.color, points: [clamped],
          ...(mark.kind === 'note' ? { text: mark.text } : {}) });
      } else if (mark.kind === 'stroke') {
        let current = [];
        const flush = () => {
          if (current.length >= 2) localMarks.push({ kind: 'stroke', color: mark.color, points: current });
          current = [];
        };
        for (let index = 0; index < points.length - 1; index += 1) {
          const clipped = clipSegmentToRect(points[index], points[index + 1], width, height);
          if (!clipped) { flush(); continue; }
          const [start, end] = clipped;
          if (!current.length) current = [start, end];
          else if (samePoint(current[current.length - 1], start)) current.push(end);
          else { flush(); current = [start, end]; }
        }
        flush();
      } else if (mark.kind === 'arrow') {
        const clipped = clipSegmentToRect(points[0], points[1], width, height);
        if (!clipped) continue;
        localMarks.push({ kind: 'arrow', color: mark.color, points: clipped });
      } else if (mark.kind === 'box' || mark.kind === 'circle') {
        const left = Math.max(0, Math.min(points[0].x, points[1].x));
        const top = Math.max(0, Math.min(points[0].y, points[1].y));
        const right = Math.min(width, Math.max(points[0].x, points[1].x));
        const bottom = Math.min(height, Math.max(points[0].y, points[1].y));
        if (right - left < 0.5 || bottom - top < 0.5) continue;
        localMarks.push({ kind: mark.kind, color: mark.color, points: [
          { x: left, y: top }, { x: right, y: bottom },
        ] });
      }
      if (localMarks.length > 256) {
        return { ok: false, error: 'The drawing is too complex for the display layout. Use fewer marks.' };
      }
    }
    totalMarks += localMarks.length;
    if (localMarks.length) {
      result.push({
        id: display.id, bounds: { ...display.bounds }, width, height,
        scaleFactor: display.scaleFactor, marks: localMarks,
      });
    }
  }
  if (!result.length || !totalMarks) {
    return { ok: false, error: 'The drawing falls outside the visible displays. Take a fresh screenshot and try again.' };
  }
  return { ok: true, displays: result };
}

function createComputerUseHost(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const supported = platform === 'linux';
  const pluginDir = options.pluginDir;
  const screen = options.screen || null;
  const inkHost = options.inkHost || null;
  let modulesPromise;
  const modules = () => {
    if (!modulesPromise) modulesPromise = loadModules(pluginDir);
    return modulesPromise;
  };
  const probeBackend = options.probeBackend || (async args => {
    const mods = await modules();
    return (options.probeBackendImpl || mods.probeBackend)(args);
  });

  let enabled = false;
  let shutdown = false;
  let generation = 0;
  let writerSeq = 0;
  let lastDiagnostics = null;
  let helperVersion = null;
  let lastHostDiagnostic = null;
  let enableIntent = 0;
  let sessionConsentGranted = false;
  let persistentPermission = 'session';
  let persistentConsentGranted = false;
  const writers = new Set();
  const desktopSessionConsent = {
    isGranted: () => persistentConsentGranted === true || sessionConsentGranted === true,
    grant: () => {
      if (!supported || !enabled || shutdown) return false;
      sessionConsentGranted = true;
      return true;
    },
    revoke: () => { sessionConsentGranted = false; },
  };

  function boundedState(state, actionLabel, diagnostic) {
    const safeState = ALLOWED_STATES.has(state) ? state : 'ready';
    return {
      state: safeState,
      ...(actionLabel ? { actionLabel: safeText(actionLabel, 80) } : {}),
      ...(diagnostic ? { diagnostic: safeText(diagnostic, 240) } : {}),
    };
  }

  function nextGeneration() {
    generation += 1;
    return generation;
  }

  function publishWriterState(writer, state, actionLabel, diagnostic) {
    if (writer.closed || writer.disabled) return null;
    const base = boundedState(state, actionLabel, diagnostic);
    if (writer.failed && state !== 'unavailable' && state !== 'off') {
      base.state = 'unavailable';
      base.diagnostic = safeText(writer.failedDiagnostic || base.diagnostic || 'Computer Use is unavailable for this connection.', 240);
    }
    const event = { ...base, generation: nextGeneration() };
    writer.lastState = event;
    try { writer.publish(event); } catch { /* renderer delivery is best-effort */ }
    return event;
  }

  async function helperStatus() {
    let resolved = null;
    try {
      const mods = await modules();
      resolved = mods.resolveHelper(env);
    } catch {
      resolved = null;
    }
    if (!resolved) return { source: 'installed', path: '', version: helperVersion || null };
    return {
      source: resolved.source || 'installed',
      path: safeText(resolved.path || '', 400),
      version: helperVersion || null,
      ...(resolved.ok ? {} : { error: safeText(resolved.error || '', 400) }),
    };
  }

  function baseStatus() {
    const permission = enabled ? persistentPermission : 'session';
    const permissionGranted = enabled && (persistentConsentGranted || sessionConsentGranted);
    if (!supported) {
      return {
        enabled: false, supported: false, state: 'unavailable', generation,
        permission: 'session', permissionGranted: false,
        diagnostic: 'Linux Computer Use is available only on Linux.',
      };
    }
    if (shutdown) {
      return {
        enabled: false, supported: true, state: 'unavailable', generation,
        permission: 'session', permissionGranted: false,
        diagnostic: 'OMP Desktop is shutting down.',
      };
    }
    return {
      enabled, supported: true, state: enabled ? 'ready' : 'off', generation,
      permission, permissionGranted,
      ...(lastHostDiagnostic ? { diagnostic: safeText(lastHostDiagnostic, 240) } : {}),
    };
  }

  function readinessStatus() {
    if (!lastDiagnostics) return null;
    return {
      readiness: lastDiagnostics.readiness || null,
      limitations: Array.isArray(lastDiagnostics.limitations) ? lastDiagnostics.limitations.slice(0, 12) : [],
    };
  }

  const observationSnapshots = new Map();
  let inkOwner = null;
  let inkTimer = null;
  let displayListenersAttached = false;
  let removeDisplayListeners = null;

  function clearInk() {
    clearTimeout(inkTimer);
    inkTimer = null;
    inkOwner = null;
    try { inkHost?.clear?.(); } catch { /* ink display is best-effort */ }
  }
  function clearInkForWriter(writer) {
    if (inkOwner === writer.id) clearInk();
  }
  function attachDisplayListeners() {
    if (displayListenersAttached || !screen || typeof screen.on !== 'function') return;
    displayListenersAttached = true;
    const changed = () => {
      clearInk();
      observationSnapshots.clear();
    };
    screen.on('display-added', changed);
    screen.on('display-removed', changed);
    screen.on('display-metrics-changed', changed);
    removeDisplayListeners = () => {
      screen.removeListener?.('display-added', changed);
      screen.removeListener?.('display-removed', changed);
      screen.removeListener?.('display-metrics-changed', changed);
    };
  }
  function recordObservation(event) {
    if (!plain(event) || typeof event.observationId !== 'string' || !plain(event.image)) return;
    attachDisplayListeners();
    const displays = snapshotDisplays(screen);
    observationSnapshots.set(event.observationId, {
      epoch: Number.isSafeInteger(event.epoch) ? event.epoch : 0,
      sessionId: safeText(event.sessionId, 128),
      image: {
        width: event.image.width, height: event.image.height,
        coordinateWidth: event.image.coordinateWidth, coordinateHeight: event.image.coordinateHeight,
        scale: event.image.scale, relative: event.image.relative === true,
        originX: event.image.originX || 0, originY: event.image.originY || 0,
      },
      displays, layout: layoutSignature(displays), at: Date.now(),
    });
    while (observationSnapshots.size > 32)
      observationSnapshots.delete(observationSnapshots.keys().next().value);
    // A fresh capture invalidates the previous drawing scene.
    clearInk();
  }
  function clearActivity(writer) {
    const pending = writer.lastActivity;
    if (!pending) return;
    writer.lastActivity = null;
    try { writer.publishActivity({ ...pending, active: false }); } catch { /* activity is best-effort */ }
  }
  async function applyWriterAnnotation(writer, payload) {
    if (!inkHost) return { status: 'error', message: 'Screen ink is not available on this Desktop.' };
    if (writer.closed || writer.failed || writer.disabled || !writer.ready || !writer.instrumented) {
      return { status: 'error', message: 'Screen ink is not available for this connection.' };
    }
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
    if (!writer.isLiveAuthorized(sessionId) || !writer.isCallTurnActive(sessionId)) {
      return { status: 'error', message: 'Screen ink requires the visible Live assistant and its active turn.' };
    }
    if (payload?.op === 'clear') {
      clearInk();
      return { status: 'cleared' };
    }
    if (payload?.op !== 'replace') return { status: 'error', message: 'Unsupported screen-ink request.' };
    const mods = await modules().catch(() => null);
    if (!mods?.validateAnnotationParams) return { status: 'error', message: 'Screen ink validation is unavailable.' };
    const validation = mods.validateAnnotationParams({
      op: 'replace', observation_id: payload.observationId, marks: payload.marks,
    });
    if (!validation.ok) return { status: 'error', message: validation.error };
    const snapshot = observationSnapshots.get(payload.observationId);
    if (!snapshot || !snapshot.displays) {
      return { status: 'error', message: 'Take a fresh full-desktop screenshot without window_id before drawing.' };
    }
    const current = snapshotDisplays(screen);
    if (!current || layoutSignature(current) !== snapshot.layout) {
      clearInk();
      return { status: 'error', message: 'The display layout changed since the screenshot. Take a fresh screenshot and try again.' };
    }
    const scene = projectAnnotationScene({ displays: current, image: snapshot.image, marks: validation.params.marks });
    if (!scene.ok) {
      clearInk();
      return { status: 'error', message: scene.error };
    }
    writer.annotationSeq = (writer.annotationSeq || 0) + 1;
    const request = {
      sequence: writer.annotationSeq,
      callId: typeof payload.callId === 'string' ? payload.callId.slice(0, 64) : '',
      displays: scene.displays,
    };
    let shown = false;
    try { shown = await inkHost.show(request); } catch { shown = false; }
    const after = snapshotDisplays(screen);
    const currentScope = !writer.closed && !writer.failed && !writer.disabled && writer.ready && writer.instrumented &&
      writer.isLiveAuthorized(sessionId) && writer.isCallTurnActive(sessionId) &&
      Boolean(after) && layoutSignature(after) === snapshot.layout;
    if (!shown || !currentScope) {
      clearInk();
      return { status: 'error', message: !shown
        ? 'Screen ink was not acknowledged in time; the drawing was cleared.'
        : 'The Live assistant or display layout changed before the ink was shown. Take a fresh screenshot and try again.' };
    }
    inkOwner = writer.id;
    clearTimeout(inkTimer);
    inkTimer = setTimeout(() => {
      inkTimer = null;
      if (inkOwner !== writer.id) return;
      inkOwner = null;
      try { inkHost.clear?.(); } catch { /* best-effort expiry */ }
    }, 90_000);
    inkTimer.unref?.();
    return { status: 'shown' };
  }

  function openWriter({
    isCurrent = () => false, confirm = async () => false, publish = () => {},
    isLiveAuthorized = () => false, isCallTurnActive = () => false,
    ensureLiveReady = null, publishActivity = () => {}, onTiming = () => {},
  } = {}) {
    const writer = {
      id: ++writerSeq,
      closed: false,
      failed: false,
      failedDiagnostic: '',
      disabled: false,
      attached: false,
      instrumented: false,
      ready: false,
      readySessionId: '',
      child: null,
      controller: null,
      lastState: null,
      pendingCalls: new Set(),
      writeQueue: Promise.resolve(),
      writeQueuedBytes: 0,
      handshakeTimer: null,
      isCurrent: typeof isCurrent === 'function' ? isCurrent : () => false,
      confirm: typeof confirm === 'function' ? confirm : async () => false,
      publish: typeof publish === 'function' ? publish : () => {},
      isLiveAuthorized: typeof isLiveAuthorized === 'function' ? isLiveAuthorized : () => false,
      isCallTurnActive: typeof isCallTurnActive === 'function' ? isCallTurnActive : () => false,
      ensureLiveReady: typeof ensureLiveReady === 'function' ? ensureLiveReady : null,
      publishActivity: typeof publishActivity === 'function' ? publishActivity : () => {},
      lastActivity: null,
      annotationSeq: 0,
      attach,
      release,
      close,
      stop,
      disable,
      revokeSessionConsent,
      status: () => writerStatus(writer),
    };

    function writerStatus() {
      const base = baseStatus();
      if (!supported || !enabled || writer.disabled || writer.failed) {
        const diagnostic = writer.failed ? (writer.failedDiagnostic || 'Computer Use failed for this connection.') : base.diagnostic;
        return {
          ...base,
          state: !supported ? 'unavailable' : !enabled ? 'off' : writer.failed ? 'unavailable' : base.state,
          ...(diagnostic ? { diagnostic: safeText(diagnostic, 240) } : {}),
          instrumented: writer.instrumented && writer.ready && !writer.failed && !writer.disabled,
        };
      }
      const last = writer.lastState;
      return {
        enabled: true, supported: true,
        permission: base.permission,
        permissionGranted: base.permissionGranted,
        state: last && ALLOWED_STATES.has(last.state) ? last.state : 'ready',
        generation: last?.generation ?? generation,
        ...(last?.actionLabel ? { actionLabel: last.actionLabel } : {}),
        ...(last?.diagnostic ? { diagnostic: last.diagnostic } : {}),
        instrumented: writer.instrumented && writer.ready && !writer.failed && !writer.disabled,
      };
    }

    function clearHandshakeTimer() {
      if (writer.handshakeTimer) { clearTimeout(writer.handshakeTimer); writer.handshakeTimer = null; }
    }

    function ensureController() {
      if (writer.controller) return Promise.resolve(writer.controller);
      return modules().then(mods => {
        if (writer.closed) throw new Error('The computer-use writer is closed.');
        if (writer.controller) return writer.controller;
        const helperEnv = Object.hasOwn(env || {}, 'COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP')
          ? env
          : { ...env, COMPUTER_USE_LINUX_PERSIST_REMOTE_DESKTOP: '1' };
        const createBackendForTurn = arg => options.createBackendImpl ? options.createBackendImpl(arg) : mods.createBackend(arg);
        const probeForTurn = arg => options.probeBackendImpl ? options.probeBackendImpl(arg) : mods.probeBackend(arg);
        const controller = mods.createTurnController({
          env: helperEnv,
          createBackend: createBackendForTurn,
          probeBackend: probeForTurn,
          combinedConsent: true,
          onTiming,
          sessionConsent: desktopSessionConsent,
          confirm: async (dialog, meta = {}) => {
            if (writer.closed || writer.failed || writer.disabled) return false;
            const sessionId = meta.turn?.sessionId || '';
            if (!writer.isCurrent(sessionId)) return false;
            if (typeof writer.confirm !== 'function') return false;
            let answer = false;
            onTiming('approvalStart');
            try { answer = Boolean(await writer.confirm(dialog, { sessionId })); }
            catch { answer = false; }
            finally { onTiming('approvalEnd'); }
            if (writer.closed || writer.failed || writer.disabled) return false;
            if (!writer.isCurrent(sessionId)) return false;
            return answer;
          },
          status: event => {
            if (writer.closed || writer.disabled) return;
            if (writer.failed) {
              if (event.state === 'stopped' || event.state === 'ready' || event.state === 'off') return;
            }
            publishWriterState(writer, event.state, event.actionLabel, event.diagnostic);
          },
          onActivity: event => {
            if (writer.closed || writer.failed || writer.disabled || !writer.ready || !writer.instrumented) return;
            const sessionId = safeText(event?.sessionId || writer.readySessionId, 128);
            if (event?.source === 'live' && (!writer.isLiveAuthorized(sessionId) || !writer.isCallTurnActive(sessionId))) return;
            const safe = {
              active: event?.active === true,
              callId: safeText(event?.callId, 128),
              action: safeText(event?.action, 64),
              label: safeText(event?.label, 80),
              epoch: Number.isSafeInteger(event?.epoch) ? event.epoch : 0,
              sessionId,
              source: event?.source === 'live' ? 'live' : 'prompt',
            };
            if (safe.active) writer.lastActivity = safe;
            else if (!writer.lastActivity || writer.lastActivity.callId !== safe.callId) return;
            else writer.lastActivity = null;
            try { writer.publishActivity(safe); } catch { /* bar delivery is best-effort */ }
          },
          onObservation: event => recordObservation(event),
          beforeDispatch: async info => {
            if (writer.closed || writer.failed || writer.disabled || !writer.ready || !writer.instrumented) return false;
            const sessionId = info?.sessionId || writer.readySessionId || '';
            if (info?.source === 'live') {
              if (!writer.isLiveAuthorized(sessionId) || !writer.isCallTurnActive(sessionId)) return false;
              if (writer.ensureLiveReady) {
                try { if ((await writer.ensureLiveReady(info)) !== true) return false; } catch { return false; }
                if (writer.closed || writer.failed || writer.disabled || !writer.ready || !writer.instrumented) return false;
                if (!writer.isLiveAuthorized(sessionId) || !writer.isCallTurnActive(sessionId)) return false;
              }
              return true;
            }
            return writer.isCurrent(sessionId);
          },
          applyAnnotation: async payload => {
            const shown = await applyWriterAnnotation(writer, payload);
            if (shown.status === 'shown') onTiming('inkAck');
            return shown;
          },
          guard: info => {
            if (writer.closed || writer.failed || writer.disabled || !writer.ready ||
                !writer.instrumented || !writer.isCurrent(info?.sessionId || '')) return false;
            if (info?.source === 'live') {
              return writer.isLiveAuthorized(info.sessionId || '') && writer.isCallTurnActive(info.sessionId || '');
            }
            return true;
          },
        });
        writer.controller = controller;
        return controller;
      }).catch(error => {
        failWriter('The computer-use controller could not be loaded.');
        throw error;
      });
    }

    function writeFrame(frame) {
      const child = writer.child;
      const stream = child?.stdio?.[5];
      if (!stream || typeof stream.write !== 'function' || writer.closed) {
        return Promise.reject(new Error('The computer-use pipe is unavailable.'));
      }
      const payload = Buffer.from(JSON.stringify(frame) + '\n', 'utf8');
      if (payload.length > MAX_REPLY_BYTES) return Promise.reject(new Error('The computer-use reply exceeds 8 MiB.'));
      if (writer.writeQueuedBytes + payload.length > MAX_REPLY_BYTES * 2) {
        failWriter('The computer-use host reply queue overflowed.');
        return Promise.reject(new Error('The computer-use reply queue overflowed.'));
      }
      writer.writeQueuedBytes += payload.length;
      const write = writer.writeQueue.then(() => new Promise((resolve, reject) => {
        if (writer.closed) return reject(new Error('The computer-use pipe is closed.'));
        const done = () => {
          writer.writeQueuedBytes = Math.max(0, writer.writeQueuedBytes - payload.length);
          resolve();
        };
        let accepted;
        try { accepted = stream.write(payload, () => done()); }
        catch (error) { writer.writeQueuedBytes = Math.max(0, writer.writeQueuedBytes - payload.length); reject(error); return; }
        if (accepted === false) stream.once('drain', () => {});
      }));
      writer.writeQueue = write.catch(() => {});
      return write;
    }

    function reply(id, result) {
      if (writer.closed) return Promise.resolve();
      let safeResult = result;
      if (!plain(safeResult) || !Array.isArray(safeResult.content)) safeResult = textError('The computer-use result was invalid.');
      const frame = { type: 'result', id, result: safeResult };
      try {
        if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > MAX_REPLY_BYTES) {
          return writeFrame({ type: 'refusal', id, message: 'The computer-use result exceeds the 8 MiB reply limit.' }).catch(() => {});
        }
      } catch {
        return Promise.resolve();
      }
      return writeFrame(frame).catch(() => {
        if (!writer.closed) failWriter('The computer-use host could not reply to the extension.');
      });
    }

    function refusePending(message) {
      for (const id of [...writer.pendingCalls]) {
        writer.pendingCalls.delete(id);
        void reply(id, textRefusal(message));
      }
    }

    function failWriter(diagnostic) {
      if (writer.failed || writer.closed) return;
      const message = safeText(diagnostic, 240) || 'Computer Use failed for this connection. Start a new connection.';
      writer.failed = true;
      writer.failedDiagnostic = message;
      writer.instrumented = false;
      writer.ready = false;
      clearHandshakeTimer();
      clearActivity(writer);
      clearInkForWriter(writer);
      refusePending(message);
      if (writer.controller) {
        void writer.controller.close().catch(() => {});
        writer.controller = null;
      }
      const failedState = { state: 'unavailable', diagnostic: message, generation: nextGeneration() };
      writer.lastState = failedState;
      if (!writer.disabled && !writer.closed) {
        try { writer.publish(failedState); } catch { /* best-effort */ }
      }
    }

    function handleFrameText(text) {
      if (!text.trim() || writer.closed) return;
      if (Buffer.byteLength(text, 'utf8') > MAX_REQUEST_BYTES) {
        failWriter('The computer-use extension sent an oversized request.');
        return;
      }
      let frame;
      try { frame = JSON.parse(text); }
      catch { failWriter('The computer-use extension sent malformed JSON.'); return; }
      if (!plain(frame) || typeof frame.type !== 'string' || !ALLOWED_INBOUND.has(frame.type)) {
        failWriter('The computer-use extension sent an unsupported frame.');
        return;
      }
      if (writer.failed || writer.disabled) {
        if (frame.type === 'call' && typeof frame.id === 'string' && frame.id.length > 0 && frame.id.length <= 256) {
          void reply(frame.id, textRefusal(writer.failed ? (writer.failedDiagnostic || 'Computer Use is unavailable for this connection.') : 'Computer Use is disabled. Enable it in Settings and start a new connection.'));
        }
        return;
      }
      if (!writer.ready && frame.type !== 'ready') {
        failWriter('The computer-use extension did not complete its handshake.');
        return;
      }
      if (frame.type === 'ready') {
        if (writer.ready) return;
        if (frame.version !== 1 || typeof frame.sessionId !== 'string' || frame.sessionId.length > 128 ||
            (frame.mode !== undefined && typeof frame.mode !== 'string' || (typeof frame.mode === 'string' && frame.mode.length > 32))) {
          failWriter('The computer-use extension sent an invalid handshake.');
          return;
        }
        writer.ready = true;
        writer.readySessionId = frame.sessionId;
        clearHandshakeTimer();
        publishWriterState(writer, 'ready');
        void ensureController().catch(() => {});
        return;
      }
      if (frame.type === 'begin') {
        if (!Number.isSafeInteger(frame.epoch) || frame.epoch < 0 || frame.epoch > 1_000_000_000 ||
            typeof frame.sessionId !== 'string' || frame.sessionId.length > 128 ||
            (frame.mode !== undefined && typeof frame.mode !== 'string') ||
            (frame.source !== undefined && frame.source !== 'live')) {
          failWriter('The computer-use extension sent an invalid turn start frame.');
          return;
        }
        if (writer.readySessionId && frame.sessionId && frame.sessionId !== writer.readySessionId) {
          failWriter('The computer-use session identity changed. Start a new connection.');
          return;
        }
        if (frame.source === 'live' && !writer.isLiveAuthorized(frame.sessionId)) {
          failWriter('The computer-use extension opened a live turn without an authorized Live assistant call.');
          return;
        }
        const source = frame.source === 'live' ||
          writer.isCallTurnActive(frame.sessionId) && writer.isLiveAuthorized(frame.sessionId) ? 'live' : 'prompt';
        void ensureController().then(controller => {
          if (writer.closed || writer.failed || writer.disabled) return;
          if (source === 'live' && (!writer.isLiveAuthorized(frame.sessionId) || !writer.isCallTurnActive(frame.sessionId))) {
            failWriter('The Live assistant is no longer authorized for computer use.');
            return;
          }
          controller.beginTurn({
            epoch: frame.epoch, sessionId: frame.sessionId, mode: frame.mode || '',
            agentKind: 'main', source, context: { agentKind: 'main', mode: frame.mode || 'rpc' },
          });
        }).catch(() => {});
        return;
      }
      if (frame.type === 'call') {
        if (typeof frame.id !== 'string' || frame.id.length < 1 || frame.id.length > 256 ||
            !Number.isSafeInteger(frame.epoch) || frame.epoch < 0 || frame.epoch > 1_000_000_000 ||
            typeof frame.sessionId !== 'string' || frame.sessionId.length > 128 ||
            typeof frame.action !== 'string' || frame.action.length > 64 || !plain(frame.params)) {
          failWriter('The computer-use extension sent an invalid tool call frame.');
          return;
        }
        if (writer.readySessionId && frame.sessionId && frame.sessionId !== writer.readySessionId) {
          failWriter('The computer-use session identity changed. Start a new connection.');
          return;
        }
        if (writer.pendingCalls.has(frame.id)) {
          failWriter('The computer-use extension reused a pending call id.');
          return;
        }
        writer.pendingCalls.add(frame.id);
        const callId = frame.id;
        const isAnnotation = frame.action === 'annotate_screen';
        void ensureController().then(async controller => {
          if (writer.closed || writer.failed || writer.disabled) {
            return textRefusal('Computer Use is not available for this connection.');
          }
          let params = frame.params;
          if (isAnnotation) {
            if (!writer.isLiveAuthorized(frame.sessionId) || !writer.isCallTurnActive(frame.sessionId)) {
              return textRefusal('Screen ink requires the visible Live assistant and its active turn.');
            }
            const mods = await modules().catch(() => null);
            if (!mods?.validateAnnotationParams) return textError('Screen ink validation is unavailable.');
            const validation = mods.validateAnnotationParams(params);
            if (!validation.ok) return textRefusal(validation.error);
            params = validation.params;
          }
          return controller.execute({
            callId,
            epoch: frame.epoch,
            sessionId: frame.sessionId,
            action: isAnnotation ? 'annotate_screen' : frame.action,
            params,
            context: { agentKind: 'main', mode: frame.mode || 'rpc' },
          });
        }).catch(error => textError(safeText(error?.message || 'Computer use failed.', 400)))
          .then(result => {
            // refusePending/close already removed the id and sent the only terminal frame.
            if (!writer.pendingCalls.delete(callId)) return;
            return reply(callId, result);
          });
        return;
      }
      if (frame.type === 'cancel') {
        if (typeof frame.id !== 'string' || frame.id.length > 256 || !Number.isSafeInteger(frame.epoch)) {
          failWriter('The computer-use extension sent an invalid cancel frame.');
          return;
        }
        void ensureController().then(controller => controller.cancel({ id: frame.id, epoch: frame.epoch })).catch(() => {});
        return;
      }
      if (frame.type === 'end') {
        if (!Number.isSafeInteger(frame.epoch) || (frame.sessionId !== undefined && typeof frame.sessionId !== 'string')) return;
        void ensureController().then(controller => controller.endTurn({ epoch: frame.epoch, reason: typeof frame.reason === 'string' ? frame.reason.slice(0, 32) : 'end' })).catch(() => {});
      }
    }

    function attach(child) {
      if (shutdown || !supported || platform !== 'linux') return;
      if (writer.closed || writer.attached || writer.failed || writer.disabled) return;
      if (!enabled) return;
      const out = child?.stdio?.[5];
      const input = child?.stdio?.[6];
      if (!out || typeof out.write !== 'function' || !input || typeof input.on !== 'function') {
        writer.failed = true;
        writer.failedDiagnostic = 'The OMP Desktop writer did not provide the dedicated computer-use pipes. Start a new connection.';
        writer.instrumented = false;
        writer.lastState = { state: 'unavailable', diagnostic: writer.failedDiagnostic, generation: nextGeneration() };
        try { writer.publish(writer.lastState); } catch { /* ignore */ }
        return;
      }
      writer.attached = true;
      writer.instrumented = true;
      writer.child = child;
      let buffer = '';
      const onData = chunk => {
        if (writer.closed) return;
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (Buffer.byteLength(buffer, 'utf8') > MAX_REQUEST_BYTES && !buffer.includes('\n')) {
          buffer = '';
          failWriter('The computer-use extension sent an oversized request.');
          return;
        }
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (Buffer.byteLength(line, 'utf8') > MAX_REQUEST_BYTES) {
            failWriter('The computer-use extension sent an oversized request.');
            break;
          }
          handleFrameText(line);
          if (writer.failed) { buffer = ''; break; }
        }
      };
      input.setEncoding?.('utf8');
      input.on('data', onData);
      input.on('error', () => failWriter('The computer-use pipe failed. Start a new connection.'));
      input.on('end', () => { if (!writer.closed && !writer.failed) failWriter('The computer-use extension closed its pipe. Start a new connection.'); });
      out.on('error', () => failWriter('The computer-use pipe failed. Start a new connection.'));
      child.once('exit', () => { if (!writer.closed) void close(); });
      writer.handshakeTimer = setTimeout(() => {
        if (!writer.ready && !writer.closed) failWriter('The computer-use extension did not complete its handshake. Start a new connection.');
      }, HANDSHAKE_TIMEOUT_MS);
      writer.handshakeTimer.unref?.();
    }

    function revokeSessionConsent(diagnostic = 'Computer Use session permission was revoked.') {
      clearActivity(writer);
      clearInkForWriter(writer);
      const controller = writer.controller;
      if (!controller || typeof controller.revokeConsent !== 'function') return;
      try { controller.revokeConsent(diagnostic); } catch { /* ignore */ }
    }

    async function release() {
      if (writer.closed || writer.failed || writer.disabled) return;
      clearActivity(writer);
      const controller = writer.controller;
      if (controller) {
        try { await controller.release('released'); } catch { /* ignore */ }
      } else {
        publishWriterState(writer, 'stopped', null, 'Computer Use was released for this turn.');
      }
    }

    async function stop(expectedGeneration) {
      if (writer.closed || writer.disabled || writer.failed) return { status: 'unavailable' };
      const active = writer.lastState;
      if (!active || active.generation !== expectedGeneration ||
          !['observing', 'controlling'].includes(active.state)) {
        return { status: 'stale', ...writerStatus() };
      }
      const controller = writer.controller;
      if (!controller) return { status: 'stale', ...writerStatus() };
      clearActivity(writer);
      clearInkForWriter(writer);
      const diagnostic = persistentConsentGranted
        ? 'Computer Use was stopped for this turn. Saved permission remains enabled.'
        : 'Computer Use was stopped for this turn.';
      try { await controller.stop(diagnostic); }
      catch { return { status: 'error', message: 'Computer Use could not be stopped.' }; }
      return { status: 'stopped', ...writerStatus() };
    }

    async function disable() {
      if (writer.closed || writer.disabled) return;
      sessionConsentGranted = false;
      writer.disabled = true;
      writer.instrumented = false;
      writer.ready = false;
      clearHandshakeTimer();
      clearActivity(writer);
      clearInkForWriter(writer);
      refusePending('Computer Use was disabled. Enable it in Settings and start a new connection.');
      const controller = writer.controller;
      writer.controller = null;
      if (controller) {
        try { await controller.stop('Computer Use was disabled.'); } catch { /* ignore */ }
        try { await controller.close(); } catch { /* ignore */ }
      }
      writer.lastState = null;
      try { writer.publish({ state: 'off', diagnostic: 'Computer Use is disabled.', generation: nextGeneration() }); } catch { /* ignore */ }
    }

    async function close() {
      if (writer.closed) return;
      writer.closed = true;
      writer.instrumented = false;
      writer.ready = false;
      clearHandshakeTimer();
      clearActivity(writer);
      clearInkForWriter(writer);
      writers.delete(writer);
      refusePending('The OMP Desktop computer-use writer closed.');
      const controller = writer.controller;
      writer.controller = null;
      if (controller) {
        try { await controller.close(); } catch { /* ignore */ }
      }
      try { writer.child?.stdio?.[5]?.end?.(); } catch { /* ignore */ }
      try { writer.child?.stdio?.[6]?.destroy?.(); } catch { /* ignore */ }
      writer.child = null;
      writer.attached = false;
    }

    writers.add(writer);
    if (writers.size > MAX_WRITERS) {
      const oldest = writers.values().next().value;
      if (oldest && oldest !== writer) void oldest.close();
    }
    return writer;
  }

  async function status(writer = null) {
    const base = baseStatus();
    const helper = await helperStatus();
    const cached = readinessStatus();
    const writerState = writer ? writer.status() : null;
    const merged = writerState ? { ...base, ...writerState, generation: writerState.generation || base.generation } : base;
    return {
      ...merged,
      helper,
      ...(cached ? { readiness: cached.readiness, limitations: cached.limitations } : {}),
      instrumented: writerState ? writerState.instrumented === true : false,
    };
  }

  async function check() {
    if (!supported) return { status: 'unavailable', diagnostic: 'Linux Computer Use is available only on Linux.', readiness: null, limitations: [] };
    if (shutdown) return { status: 'unavailable', diagnostic: 'OMP Desktop is shutting down.', readiness: null, limitations: [] };
    let result;
    try { result = await probeBackend({ env }); }
    catch (error) {
      const mods = await modules().catch(() => null);
      result = { status: 'unavailable', diagnostic: safeText(mods?.sanitizeMessage?.(error?.message) || error?.message || 'Computer Use check failed.', 240), readiness: null, limitations: [] };
    }
    if (result?.status === 'busy' && lastDiagnostics) {
      return { ...lastDiagnostics, busy: true, diagnostic: 'Another Linux Computer Use session is active; showing the last diagnostics.' };
    }
    if (result?.status === 'ready') {
      lastDiagnostics = result;
      helperVersion = result.server?.version || helperVersion;
      lastHostDiagnostic = null;
    } else if (result?.status === 'busy') {
      lastHostDiagnostic = 'Computer Use is currently in use.';
    } else {
      lastHostDiagnostic = safeText(result?.diagnostic || 'Computer Use helper is unavailable.', 240);
    }
    const helper = { ...(await helperStatus()), ...(result?.helper || {}) };
    if (!helper.version && result?.server?.version) helper.version = result.server.version;
    return {
      ...result,
      helper: { ...helper, version: helper.version || null },
      ...(result?.readiness ? { readiness: result.readiness } : {}),
      limitations: Array.isArray(result?.limitations) ? result.limitations.slice(0, 12) : [],
      ...(result?.diagnostic ? { diagnostic: safeText(result.diagnostic, 240) } : {}),
    };
  }

  async function setEnabled(next) {
    if (typeof next !== 'boolean') return { status: 'unavailable', enabled, message: 'Invalid Computer Use setting.' };
    if (!supported) return { status: 'unavailable', enabled: false, message: 'Linux Computer Use is available only on Linux.' };
    if (shutdown) return { status: 'unavailable', enabled: false, message: 'OMP Desktop is shutting down.' };
    const intent = ++enableIntent;
    if (next === enabled) return { status: enabled ? 'ready' : 'off', ...(await status()) };
    if (!next) {
      enabled = false;
      sessionConsentGranted = false;
      persistentConsentGranted = false;
      persistentPermission = 'session';
      nextGeneration();
      const active = [...writers];
      for (const writer of active) await writer.disable();
      lastHostDiagnostic = null;
      return { status: 'off', ...(await status()) };
    }
    let checked;
    try { checked = await probeBackend({ env }); }
    catch (error) {
      const mods = await modules().catch(() => null);
      checked = { status: 'unavailable', diagnostic: safeText(mods?.sanitizeMessage?.(error?.message) || error?.message || 'The Linux Computer Use helper could not be verified.', 240) };
    }
    // A newer enable/disable request wins over a late probe result.
    if (intent !== enableIntent || shutdown) return { status: enabled ? 'ready' : 'off', ...(await status()) };
    if (checked?.status !== 'ready') {
      const diagnostic = safeText(checked?.diagnostic || 'The Linux Computer Use helper could not be verified.', 240);
      lastHostDiagnostic = diagnostic;
      return {
        status: 'unavailable', enabled: false, diagnostic,
        ...(checked?.readiness ? { readiness: checked.readiness } : {}),
        limitations: Array.isArray(checked?.limitations) ? checked.limitations.slice(0, 12) : [],
        helper: checked?.helper || await helperStatus(),
      };
    }
    enabled = true;
    persistentConsentGranted = persistentPermission === 'always';
    lastDiagnostics = checked;
    helperVersion = checked.server?.version || helperVersion;
    lastHostDiagnostic = null;
    nextGeneration();
    return { status: 'ready', ...(await status()) };
  }

  async function setPermission(permission) {
    if (permission !== 'session' && permission !== 'always') {
      return { status: 'unavailable', message: 'Invalid Computer Use permission.' };
    }
    if (!supported) {
      return { status: 'unavailable', enabled: false, message: 'Linux Computer Use is available only on Linux.' };
    }
    if (shutdown) {
      return { status: 'unavailable', enabled: false, message: 'OMP Desktop is shutting down.' };
    }
    if (permission === 'always') {
      if (!enabled) {
        return { status: 'unavailable', enabled: false, message: 'Enable Computer Use before saving Always allow permission.' };
      }
      persistentPermission = 'always';
      persistentConsentGranted = true;
      nextGeneration();
      return { status: 'ready', ...(await status()) };
    }
    persistentPermission = 'session';
    persistentConsentGranted = false;
    sessionConsentGranted = false;
    nextGeneration();
    for (const writer of [...writers]) {
      try { writer.revokeSessionConsent('Computer Use saved permission was turned off.'); } catch { /* ignore */ }
    }
    return { status: enabled ? 'ready' : 'off', ...(await status()) };
  }

  async function stop(expectedGeneration) {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) return { status: 'unavailable', message: 'Invalid Computer Use generation.' };
    if (!supported || !enabled) return { status: 'unavailable', ...(await status()) };
    let matched = null;
    for (const writer of writers) {
      if (writer.lastState?.generation === expectedGeneration) { matched = writer; break; }
    }
    const result = matched ? await matched.stop(expectedGeneration) : { status: 'stale', ...(await status()) };
    sessionConsentGranted = false;
    const otherDiagnostic = persistentConsentGranted
      ? 'Computer Use was stopped for this turn. Saved permission remains enabled.'
      : 'Computer Use was stopped for this session.';
    for (const writer of writers) {
      if (writer === matched) continue;
      try { writer.revokeSessionConsent(otherDiagnostic); } catch { /* ignore */ }
    }
    return result;
  }

  async function releaseAll(shouldRelease = null) {
    if (typeof shouldRelease !== 'function') sessionConsentGranted = false;
    for (const writer of [...writers]) {
      if (typeof shouldRelease === 'function') {
        let allowed = false;
        try { allowed = shouldRelease(writer) === true; } catch { allowed = false; }
        if (!allowed) continue;
      }
      try { await writer.release(); } catch { /* ignore */ }
    }
  }

  async function shutdownHost() {
    if (shutdown) return;
    shutdown = true;
    enableIntent += 1;
    enabled = false;
    sessionConsentGranted = false;
    persistentConsentGranted = false;
    persistentPermission = 'session';
    nextGeneration();
    clearInk();
    observationSnapshots.clear();
    try { removeDisplayListeners?.(); } catch { /* ignore */ }
    removeDisplayListeners = null;
    displayListenersAttached = false;
    const active = [...writers];
    await Promise.allSettled(active.map(writer => writer.close()));
    writers.clear();
  }

  function restorePersistedEnabled(value, permission = 'session') {
    if (!supported || shutdown) return false;
    sessionConsentGranted = false;
    if (value !== true) {
      persistentPermission = 'session';
      persistentConsentGranted = false;
      return false;
    }
    persistentPermission = permission === 'always' ? 'always' : 'session';
    persistentConsentGranted = persistentPermission === 'always';
    if (!enabled) {
      enabled = true;
      lastHostDiagnostic = null;
      nextGeneration();
    }
    return true;
  }

  return {
    get enabled() { return enabled; },
    get supported() { return supported; },
    openWriter,
    status,
    check,
    setEnabled,
    setPermission,
    restorePersistedEnabled,
    stop,
    releaseAll,
    shutdown: shutdownHost,
  };
}

module.exports = {
  createComputerUseHost,
  projectAnnotationScene,
  resolvePluginDir,
  MAX_REQUEST_BYTES,
  MAX_REPLY_BYTES,
  HANDSHAKE_TIMEOUT_MS,
  safeText,
};
