import {
  BackendError,
  createBackend as defaultCreateBackend,
  probeBackend as defaultProbeBackend,
  sanitizeMessage,
} from './backend.mjs';
import { validateAnnotationParams } from './annotation.mjs';
import {
  ACTION_LABELS,
  createObservationState,
  errorResult,
  invalidateAllObservationState,
  invalidateObservationRefs,
  isMutationAction,
  isObservationAction,
  mapMutationCall,
  mapObservationCall,
  mapPoint,
  presentBackendOutcome,
  refusalResult,
  resetTurnState,
  safeLabel,
  textResult,
  validateToolParams,
} from './tool.mjs';

const STOPPED_MESSAGE = 'Linux Computer Use was stopped for this turn. Send a new prompt to ask again.';

function observationDialog() {
  return {
    kind: 'observation',
    title: 'Allow Linux screen access?',
    message: 'Allow OMP to observe the Linux desktop for this turn? App names, accessibility data and screenshots may reach the model and may be saved in this chat’s journal.',
    buttons: ['Cancel', 'Allow screen access'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function controlDialog(plan) {
  const target = safeLabel(plan?.targetLabel || 'the requested target', 160);
  const actionLabel = safeLabel(plan?.actionLabel || 'computer input', 80);
  let message;
  if (plan?.wholeDesktopDrag) {
    message = `Allow explicit whole-desktop control: ${actionLabel} on ${target} for the rest of this turn? It can move the pointer and drag across any window and change which window has focus. Only this turn is approved.`;
  } else if (plan?.wholeDesktop) {
    message = `Allow ${actionLabel} on ${target} for the rest of this turn? It can move the pointer, send keyboard or mouse input and change which window has focus across the whole desktop. Only this turn is approved.`;
  } else {
    message = `Allow ${actionLabel} on ${target} for the rest of this turn? It can move the pointer, send keyboard or mouse input and change which window has focus. Only this turn is approved.`;
  }
  return {
    kind: 'control',
    title: 'Allow Linux computer control?',
    message,
    buttons: ['Cancel', 'Allow computer control'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function combinedSessionDialog(call, plan = null) {
  const actionLabel = safeLabel(plan?.actionLabel || ACTION_LABELS[call?.action] || 'computer use', 80);
  const first = plan
    ? ` First action: ${actionLabel} on ${safeLabel(plan?.targetLabel || 'the requested target', 160)}.`
    : ` First request: ${actionLabel}.`;
  const message = `Allow OMP to observe the Linux desktop and control input for this Desktop session until Stop, Disable or quit?${first} App names, accessibility data and screenshots may reach the model and may be saved in this chat’s journal. Control can move the pointer, send keyboard or mouse input, and change which window has focus across the whole desktop. Only this Desktop app launch is approved.`;
  return {
    kind: 'session',
    title: 'Allow Linux Computer Use for this Desktop session?',
    message,
    buttons: ['Cancel', 'Allow for this session'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    void Promise.resolve(promise).catch(() => {});
    return Promise.resolve(false);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish(false);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(value => finish(value), () => finish(false));
  });
}

export function createTurnController({
  env = process.env,
  createBackend = defaultCreateBackend,
  probeBackend = defaultProbeBackend,
  confirm = async () => false,
  status = () => {},
  guard = null,
  validateContext = null,
  helper = null,
  combinedConsent = false,
  sessionConsent = null,
  onActivity = () => {},
  onTiming = () => {},
  applyAnnotation = null,
  beforeDispatch = null,
  onObservation = null,
} = {}) {
  let closed = false;
  let turn = null;
  let backend = null;
  let capabilities = null;
  let activeContext = null;
  let observationState = createObservationState();
  let lastDiagnostics = null;
  let currentUiState = 'ready';
  let lastPublished = '';
  let closingBackend = null;

  const sharedConsentGranted = () => combinedConsent &&
    typeof sessionConsent?.isGranted === 'function' && sessionConsent.isGranted() === true;
  const grantSharedConsent = () => {
    if (!combinedConsent) return;
    try { sessionConsent?.grant?.(); } catch { /* host owns session grant state */ }
  };
  const revokeSharedConsent = () => {
    if (!combinedConsent) return;
    try { sessionConsent?.revoke?.(); } catch { /* host owns session grant state */ }
  };

  const noteActivity = (call, active) => {
    try {
      onActivity({
        active, callId: call.id, action: call.action,
        label: ACTION_LABELS[call.action] || call.action,
        epoch: call.epoch, sessionId: call.sessionId, source: call.turn?.source || 'prompt',
      });
    } catch { /* activity display is best-effort */ }
  };
  const dispatchActive = async (call, active, backendAction, args) => {
    noteActivity(call, true);
    onTiming('dispatch');
    try {
      const result = await active.call(backendAction, args, call.controller.signal);
      if (isObservationAction(backendAction)) onTiming('observation');
      return result;
    } finally {
      onTiming('returned');
      noteActivity(call, false);
    }
  };
  const liveBarReady = async call => {
    if (call.turn?.source !== 'live' || typeof beforeDispatch !== 'function') return true;
    try {
      return (await beforeDispatch({
        callId: call.id, action: call.action, epoch: call.epoch, sessionId: call.sessionId,
        source: call.turn.source,
      })) === true;
    } catch { return false; }
  };
  const LIVE_BAR_UNAVAILABLE = 'The Live assistant bar is not ready to show computer activity. Reopen it and try again.';

  const publish = (state, actionLabel, diagnostic) => {
    currentUiState = state;
    const event = {
      state,
      ...(actionLabel ? { actionLabel: safeLabel(actionLabel, 80) } : {}),
      ...(diagnostic ? { diagnostic: sanitizeMessage(diagnostic, 240) } : {}),
    };
    const signature = JSON.stringify(event);
    if (signature === lastPublished) return;
    lastPublished = signature;
    try { status(event, activeContext); } catch { /* status display is best-effort */ }
  };

  const closeBackend = async () => {
    const current = backend;
    backend = null;
    capabilities = null;
    if (!current) {
      if (closingBackend) await closingBackend;
      return;
    }
    const closing = Promise.resolve().then(() => current.close()).catch(() => {});
    closingBackend = closing;
    await closing;
    if (closingBackend === closing) closingBackend = null;
  };

  const ensureBackend = async (signal, call) => {
    const ownerTurn = call?.turn || turn;
    if (closingBackend) await closingBackend;
    if (closed || !turn || turn !== ownerTurn || turn.stopped) {
      throw new BackendError('The computer-use request was cancelled.', { code: 'cancelled' });
    }
    if (backend) return backend;
    const created = createBackend({ env });
    if (!created || typeof created.call !== 'function' || typeof created.close !== 'function') {
      throw new BackendError('The Linux computer-use backend is unavailable.', { code: 'unavailable' });
    }
    backend = created;
    try {
      if (typeof created.ensureReady === 'function') capabilities = await created.ensureReady(signal);
      else if (created.capabilities && typeof created.capabilities === 'object') capabilities = created.capabilities;
      if (closed || !turn || turn !== ownerTurn || turn.stopped) {
        throw new BackendError('The computer-use request was cancelled.', { code: 'cancelled' });
      }
    } catch (error) {
      if (backend === created) { backend = null; capabilities = null; }
      try { await created.close(); } catch { /* ignore */ }
      throw error;
    }
    onTiming('helperReady');
    return created;
  };

  const turnLive = call => !closed && Boolean(turn) && turn === call.turn && !turn.stopped &&
    turn.epoch === call.epoch && !call.signal?.aborted && !call.controller.signal.aborted;

  const checkLive = (call, phase) => {
    call.phase = phase;
    if (closed) return 'closed';
    if (!turn || turn !== call.turn) return 'stale';
    if (turn.stopped) return 'stopped';
    if (turn.epoch !== call.epoch) return 'stale';
    if (call.signal?.aborted || call.controller.signal.aborted) return 'cancelled';
    if (call.sessionId && turn.sessionId && call.sessionId !== turn.sessionId) return 'stale';
    if (optionsGuard(guard, call, phase)) return 'ok';
    return 'stale';
  };
  const optionsGuard = (fn, call, phase) => {
    if (typeof fn !== 'function') return true;
    try {
      return fn({
        sessionId: call.sessionId || turn?.sessionId || '',
        action: call.action,
        params: call.params,
        phase,
        epoch: call.epoch,
        source: call.turn?.source || 'prompt',
        context: call.context,
      }) !== false;
    } catch {
      return false;
    }
  };

  const revokeActiveTurn = async diagnostic => {
    if (turn) {
      turn.stopped = true;
      turn.observationGranted = false;
      turn.controlGranted = false;
      turn.wholeDesktopGranted = false;
      if (turn.pending) {
        try { turn.pending.controller.abort(new Error('revoked')); } catch { /* ignore */ }
      }
    }
    revokeSharedConsent();
    invalidateAllObservationState(observationState);
    await closeBackend();
    publish('stopped', null, diagnostic);
  };

  const handleNotLive = async (status, call, { afterDispatch = false } = {}) => {
    invalidateAllObservationState(observationState);
    const ownsTurn = Boolean(turn && turn === call.turn && !closed);
    if (status === 'stopped') return refusalResult(STOPPED_MESSAGE);
    if (!ownsTurn) {
      if (afterDispatch || call.dispatched) {
        return errorResult('The action belonged to a previous turn; its outcome is unknown.');
      }
      return refusalResult('This computer-use request belonged to a previous turn.');
    }
    if (status === 'cancelled' || status === 'closed') {
      if (afterDispatch) {
        await revokeActiveTurn('The computer-use request was interrupted.');
        return errorResult('The computer-use action was interrupted after dispatch; its outcome is unknown.');
      }
      await revokeActiveTurn('The computer-use request was cancelled.');
      return refusalResult('The computer-use request was cancelled.');
    }
    if (afterDispatch) {
      await revokeActiveTurn('The chat or turn changed before the action result arrived.');
      return errorResult('The action may have run, but the turn changed before its result arrived; its outcome is unknown.');
    }
    await revokeActiveTurn('The chat or turn is no longer active.');
    return refusalResult('The chat or turn is no longer active. Start a new request in the current chat.');
  };

  const backendStartFailure = async (error, call) => {
    const code = typeof error?.code === 'string' ? error.code : 'error';
    const message = sanitizeMessage(error?.message || 'The Linux computer-use helper could not be started.', 400);
    const ownsTurn = Boolean(turn && turn === call.turn && !closed);
    if (!ownsTurn) {
      if (call.dispatched) return errorResult('The action belonged to a previous turn; its outcome is unknown.');
      return refusalResult('This computer-use request belonged to a previous turn.');
    }
    await closeBackend();
    if (call.signal?.aborted || call.controller.signal.aborted || code === 'cancelled') {
      await revokeActiveTurn('The computer-use request was cancelled.');
      return refusalResult('The computer-use request was cancelled.');
    }
    if (code === 'busy') {
      publish(currentUiState === 'controlling' ? 'controlling' : turn?.observationGranted ? 'observing' : 'ready',
        null, 'Another Linux Computer Use session is active.');
      return refusalResult('Another Linux Computer Use session is active. Close it or wait for it to finish.');
    }
    invalidateAllObservationState(observationState);
    publish('unavailable', null, message);
    return errorResult(message);
  };

  const handleBackendError = async (error, call) => {
    const code = typeof error?.code === 'string' ? error.code : 'error';
    const message = sanitizeMessage(error?.message || 'Computer-use helper failed.', 400);
    const ownsTurn = Boolean(turn && turn === call.turn && !closed);
    if (!ownsTurn) {
      if (call.dispatched || error?.uncertain) return errorResult('The computer-use action was interrupted; its outcome is unknown.');
      return refusalResult('This computer-use request belonged to a previous turn.');
    }
    const dispatchFailure = call.dispatched && (error?.uncertain === true ||
      ['interrupted', 'timeout', 'cancelled', 'closed', 'protocol'].includes(code));
    if (dispatchFailure || ['interrupted', 'timeout', 'protocol'].includes(code) ||
        (code === 'cancelled' && call.dispatched)) {
      invalidateAllObservationState(observationState);
      await closeBackend();
      await revokeActiveTurn(message || 'The computer-use helper was interrupted.');
      return errorResult(call.dispatched
        ? 'The computer-use action was interrupted after dispatch; its outcome is unknown.'
        : 'The computer-use helper stopped before replying; the turn was invalidated.');
    }
    if (code === 'cancelled') {
      await revokeActiveTurn('The computer-use request was cancelled.');
      return refusalResult('The computer-use request was cancelled.');
    }
    if (code === 'busy') return refusalResult(message || 'Another Linux Computer Use session is active.');
    if (code === 'mcp-error' || code === 'invalid' || code === 'unsupported') {
      invalidateAllObservationState(observationState);
      return errorResult(message);
    }
    await closeBackend();
    invalidateAllObservationState(observationState);
    publish('unavailable', null, message);
    return errorResult(message);
  };

  const askConfirm = async (dialog, call) => {
    if (typeof confirm !== 'function') return 'denied';
    if (!turnLive(call)) return 'stale';
    let answer = false;
    try {
      answer = await raceWithAbort(confirm(dialog, {
        signal: call.controller.signal,
        context: call.context,
        turn: { epoch: call.epoch, sessionId: call.sessionId },
      }), call.controller.signal);
    } catch {
      answer = false;
    }
    if (!turnLive(call)) return 'stale';
    if (call.signal?.aborted || call.controller.signal.aborted) return 'cancelled';
    return answer === true ? 'allowed' : 'denied';
  };

  const verifyTarget = async (active, plan, call) => {
    if (!plan.verifyWindow && !plan.wholeDesktopDrag) return { ok: true };
    let list;
    try {
      list = await dispatchActive(call, active, 'list_windows', {});
      if (list?.capabilities) capabilities = list.capabilities;
    } catch (error) {
      return { ok: false, error: 'Could not verify the target window before dispatch.', backendError: error };
    }
    if (!list?.ok || !list.value || !Array.isArray(list.value.windows)) {
      return { ok: false, error: 'Could not verify the target window before dispatch.' };
    }
    if (plan.targetWindowId !== null && plan.targetWindowId !== undefined) {
      const window = list.value.windows.find(item => item && item.window_id === plan.targetWindowId);
      if (!window) return { ok: false, error: 'The target window is no longer listed. Observe windows again before input.' };
      if (plan.requiresFocus && window.focused !== true) {
        return { ok: false, error: 'The target window is not focused. Activate and observe it before sending input.' };
      }
    }
    if (plan.wholeDesktopDrag) {
      let focused;
      try { focused = await dispatchActive(call, active, 'focused_window', {}); }
      catch { return { ok: false, error: 'Could not verify the foreground window for whole-desktop drag.' }; }
      if (focused?.capabilities) capabilities = focused.capabilities;
      if (!focused?.ok || !focused.value || !focused.value.focused_window || focused.value.error) {
        return { ok: false, error: 'Could not verify the foreground window for whole-desktop drag.' };
      }
    }
    return { ok: true };
  };

  const runObservation = async call => {
    if (turn.observationDenied) return refusalResult('Screen access was declined for this turn. Send a new prompt to ask again.');
    let status = checkLive(call, 'before-prompt');
    if (status !== 'ok') return handleNotLive(status, call);
    if (!await liveBarReady(call)) return refusalResult(LIVE_BAR_UNAVAILABLE);
    if (!turn.observationGranted) {
      if (combinedConsent) {
        if (sharedConsentGranted()) {
          turn.observationGranted = true;
          turn.controlGranted = true;
          turn.wholeDesktopGranted = true;
        } else {
          const consent = await askConfirm(combinedSessionDialog(call), call);
          if (consent === 'stale') {
            const after = checkLive(call, 'after-prompt');
            return handleNotLive(after === 'ok' ? 'stale' : after, call);
          }
          if (consent === 'cancelled') {
            await revokeActiveTurn('The computer-use request was cancelled.');
            return refusalResult('The computer-use request was cancelled.');
          }
          if (consent !== 'allowed') {
            turn.observationDenied = true;
            turn.controlDenied = true;
            turn.observationGranted = false;
            turn.controlGranted = false;
            await revokeActiveTurn('Computer Use access was declined for this Desktop session.');
            return refusalResult('Computer Use access was declined for this Desktop session. Send a new prompt to ask again.');
          }
          status = checkLive(call, 'after-prompt');
          if (status !== 'ok') return handleNotLive(status, call);
          grantSharedConsent();
          turn.observationGranted = true;
          turn.controlGranted = true;
          turn.wholeDesktopGranted = true;
        }
        publish('observing', ACTION_LABELS[call.action]);
      } else {
        const consent = await askConfirm(observationDialog(), call);
        if (consent === 'stale') {
          const after = checkLive(call, 'after-prompt');
          return handleNotLive(after === 'ok' ? 'stale' : after, call);
        }
        if (consent === 'cancelled') {
          await revokeActiveTurn('The screen-access request was cancelled.');
          return refusalResult('The computer-use request was cancelled.');
        }
        if (consent !== 'allowed') {
          turn.observationDenied = true;
          turn.observationGranted = false;
          await revokeActiveTurn('Screen access was declined for this turn.');
          return refusalResult('Screen access was declined for this turn. Send a new prompt to ask again.');
        }
        status = checkLive(call, 'after-prompt');
        if (status !== 'ok') return handleNotLive(status, call);
        turn.observationGranted = true;
        publish('observing', ACTION_LABELS[call.action]);
      }
    }
    let active;
    try { active = await ensureBackend(call.controller.signal, call); }
    catch (error) { return backendStartFailure(error, call); }
    status = checkLive(call, 'after-backend-start');
    if (status !== 'ok') return handleNotLive(status, call);
    if (!await liveBarReady(call)) return refusalResult(LIVE_BAR_UNAVAILABLE);
    const caps = capabilities || active.capabilities || null;
    if (!caps) return errorResult('The computer-use helper did not report its supported tools.');
    capabilities = caps;
    const mapped = mapObservationCall(call.action, call.params, observationState, caps);
    if (!mapped.ok) return refusalResult(mapped.error);
    let result;
    try { result = await dispatchActive(call, active, call.action, mapped.args); }
    catch (error) { return handleBackendError(error, call); }
    if (result.capabilities) capabilities = result.capabilities;
    status = checkLive(call, 'after-observation');
    if (status !== 'ok') {
      invalidateObservationRefs(observationState);
      return handleNotLive(status, call);
    }
    const presented = presentBackendOutcome({
      action: call.action, params: call.params, plan: mapped, backend: result,
      state: observationState, helper: result.helper || helper || { path: '', source: 'configured' },
    });
    if (presented.isError !== true) {
      publish('observing', ACTION_LABELS[call.action]);
      if (call.action === 'screenshot' && typeof onObservation === 'function') {
        const observationId = presented.details?.observationId;
        const record = typeof observationId === 'string' ? observationState.observations.get(observationId) : null;
        if (record?.kind === 'screenshot' && record.image) {
          try {
            onObservation({
              observationId, epoch: turn.epoch, sessionId: call.sessionId,
              windowId: record.windowId ?? null, image: { ...record.image },
            });
          } catch { /* the host owns the ink display */ }
        }
      }
    }
    return presented;
  };

  const runMutation = async call => {
    if (turn.observationDenied) return refusalResult('Screen access was declined for this turn. Send a new prompt to ask again.');
    if (!turn.observationGranted || !observationState.observationUsed) {
      return refusalResult('Observe the desktop successfully in this turn before requesting input.');
    }
    if (turn.controlDenied) return refusalResult('Computer control was declined for this turn. Send a new prompt to ask again.');
    let status = checkLive(call, 'before-map');
    if (status !== 'ok') return handleNotLive(status, call);
    if (!await liveBarReady(call)) return refusalResult(LIVE_BAR_UNAVAILABLE);
    if (!capabilities) return refusalResult('Observe the desktop again before requesting input.');
    const plan = mapMutationCall(call.action, call.params, observationState, capabilities);
    if (!plan.ok) return refusalResult(plan.error);
    const wholeDesktop = plan.wholeDesktop === true || plan.wholeDesktopDrag === true;
    if (!turn.controlGranted || (wholeDesktop && !turn.wholeDesktopGranted)) {
      status = checkLive(call, 'before-prompt');
      if (status !== 'ok') return handleNotLive(status, call);
      let consent;
      if (combinedConsent) {
        if (sharedConsentGranted()) {
          turn.observationGranted = true;
          turn.controlGranted = true;
          turn.wholeDesktopGranted = true;
          consent = 'allowed';
        } else {
          consent = await askConfirm(combinedSessionDialog(call, plan), call);
        }
      } else {
        consent = await askConfirm(controlDialog(plan), call);
      }
      if (consent === 'stale') {
        const after = checkLive(call, 'after-prompt');
        return handleNotLive(after === 'ok' ? 'stale' : after, call);
      }
      if (consent === 'cancelled') {
        await revokeActiveTurn('The computer-control request was cancelled.');
        return refusalResult('The computer-use request was cancelled.');
      }
      if (consent !== 'allowed') {
        turn.controlDenied = true;
        if (combinedConsent) turn.observationDenied = true;
        turn.controlGranted = false;
        if (combinedConsent) {
          await revokeActiveTurn('Computer Use access was declined for this Desktop session.');
          return refusalResult('Computer Use access was declined for this Desktop session. Send a new prompt to ask again.');
        }
        await revokeActiveTurn('Computer control was declined for this turn.');
        return refusalResult('Computer control was declined for this turn. Send a new prompt to ask again.');
      }
      status = checkLive(call, 'after-prompt');
      if (status !== 'ok') return handleNotLive(status, call);
      if (combinedConsent) grantSharedConsent();
      turn.controlGranted = true;
      if (combinedConsent || wholeDesktop) turn.wholeDesktopGranted = true;
      if (combinedConsent) turn.observationGranted = true;
      publish('controlling', plan.actionLabel);
    }
    status = checkLive(call, 'before-dispatch-check');
    if (status !== 'ok') return handleNotLive(status, call);
    let active;
    try { active = await ensureBackend(call.controller.signal, call); }
    catch (error) { return backendStartFailure(error, call); }
    status = checkLive(call, 'after-backend-start');
    if (status !== 'ok') return handleNotLive(status, call);
    const verification = await verifyTarget(active, plan, call);
    if (!verification.ok) {
      invalidateAllObservationState(observationState);
      if (verification.backendError) {
        const code = verification.backendError?.code;
        if (code === 'interrupted' || code === 'timeout' || code === 'cancelled' || code === 'protocol' || code === 'closed') {
          return handleBackendError(verification.backendError, call);
        }
      }
      status = checkLive(call, 'after-verify');
      if (status !== 'ok') return handleNotLive(status, call);
      return refusalResult(verification.error);
    }
    status = checkLive(call, 'before-dispatch');
    if (status !== 'ok') return handleNotLive(status, call);
    if (!await liveBarReady(call)) return refusalResult(LIVE_BAR_UNAVAILABLE);
    status = checkLive(call, 'after-bar-check');
    if (status !== 'ok') return handleNotLive(status, call);
    call.phase = 'dispatch';
    call.dispatched = true;
    if (turn.pending && turn.pending.controller === call.controller) turn.pending.dispatched = true;
    let result;
    try { result = await dispatchActive(call, active, call.action, plan.args); }
    catch (error) { return handleBackendError(error, call); }
    if (result.capabilities) capabilities = result.capabilities;
    status = checkLive(call, 'after-dispatch');
    if (status !== 'ok') return handleNotLive(status, call, { afterDispatch: true });
    const presented = presentBackendOutcome({
      action: call.action, params: call.params, plan, backend: result,
      state: observationState, helper: result.helper || helper || { path: '', source: 'configured' },
    });
    if (presented.isError !== true) publish('controlling', plan.actionLabel);
    return presented;
  };

  const runAnnotation = async call => {
    const params = call.params;
    const isClear = params?.op === 'clear';
    if (!isClear && turn.observationDenied) {
      return refusalResult('Screen access was declined for this turn. Send a new prompt to ask again.');
    }
    let status = checkLive(call, 'before-annotation');
    if (status !== 'ok') return handleNotLive(status, call);
    if (!isClear && call.turn?.source !== 'live') {
      return refusalResult('Screen ink is available only during an authorized Live assistant call.');
    }
    if (typeof applyAnnotation !== 'function') return errorResult('Screen ink is unavailable on this Desktop.');
    if (isClear) {
      if (!await liveBarReady(call)) return refusalResult(LIVE_BAR_UNAVAILABLE);
      let cleared;
      try {
        cleared = await applyAnnotation({
          op: 'clear', callId: call.id, epoch: call.epoch, sessionId: call.sessionId,
          source: call.turn?.source || 'prompt', action: 'annotate_screen',
        });
      } catch { return errorResult('Screen ink could not be cleared.'); }
      if (!cleared || cleared.status !== 'cleared') return errorResult(cleared?.message || 'Screen ink could not be cleared.');
      return textResult(JSON.stringify({ ok: true, action: 'annotate_screen', op: 'clear', cleared: true }), { action: 'annotate_screen', ok: true });
    }
    if (!turn.observationGranted) {
      return refusalResult('Allow screen access and take a fresh full-desktop screenshot before drawing.');
    }
    const record = observationState.observations.get(params.observation_id);
    if (!record || record.kind !== 'screenshot' || observationState.currentScreenshotId !== params.observation_id) {
      return refusalResult('Take a fresh full-desktop screenshot without window_id, then annotate that observation.');
    }
    if (record.windowId != null || record.image?.relative === true) {
      return refusalResult('Window screenshots are relative and cannot anchor screen ink. Take a full-desktop screenshot without window_id.');
    }
    const marks = [];
    for (const mark of params.marks) {
      const points = [];
      for (const point of mark.points) {
        const mapped = mapPoint(record, point.x, point.y, `annotation ${mark.kind} point`);
        if (mapped.error) return refusalResult(mapped.error);
        points.push({ x: mapped.x, y: mapped.y });
      }
      marks.push({
        kind: mark.kind, color: mark.color, points,
        ...(mark.kind === 'note' ? { text: mark.text } : {}),
      });
    }
    if (!await liveBarReady(call)) return refusalResult(LIVE_BAR_UNAVAILABLE);
    status = checkLive(call, 'before-annotation-paint');
    if (status !== 'ok') return handleNotLive(status, call);
    let painted;
    try {
      painted = await applyAnnotation({
        op: 'replace', callId: call.id, epoch: call.epoch, sessionId: call.sessionId,
        observationId: params.observation_id, image: { ...record.image }, marks,
        source: call.turn?.source || 'live', action: 'annotate_screen',
      });
    } catch { return errorResult('Screen ink could not be shown.'); }
    status = checkLive(call, 'after-annotation');
    if (status !== 'ok') return handleNotLive(status, call, { afterDispatch: true });
    if (!painted || painted.status !== 'shown') {
      return errorResult(painted?.message || 'Screen ink was not acknowledged; the drawing was cleared.');
    }
    return textResult(JSON.stringify({ ok: true, action: 'annotate_screen', op: 'replace', marks: marks.length }),
      { action: 'annotate_screen', ok: true });
  };

  return {
    async probe({ signal } = {}) {
      if (backend) {
        return lastDiagnostics
          ? { ...lastDiagnostics, busy: true, diagnostic: 'Computer Use is in use; showing the last diagnostics.' }
          : { status: 'busy', busy: true, helper: null, server: null, capabilities: null, readiness: null, limitations: [], diagnostic: 'Computer Use is currently in use.' };
      }
      const result = await probeBackend({ env, signal });
      if (result?.status === 'busy' && lastDiagnostics) {
        return { ...lastDiagnostics, busy: true, diagnostic: 'Another session holds the helper lock; showing the last diagnostics.' };
      }
      if (result?.status === 'ready') lastDiagnostics = result;
      return result;
    },
    beginTurn({ epoch, sessionId = '', mode = '', agentKind = 'main', context = null, source = 'prompt' } = {}) {
      if (closed) return { status: 'closed' };
      if (agentKind !== 'main') return { status: 'refused' };
      if (turn?.pending) {
        try { turn.pending.controller.abort(new Error('new turn')); } catch { /* ignore */ }
      }
      const previous = turn;
      if (previous) previous.stopped = true;
      void closeBackend();
      const shared = sharedConsentGranted();
      turn = {
        epoch: Number.isSafeInteger(epoch) ? epoch : 0,
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        mode: typeof mode === 'string' ? mode : '',
        agentKind: 'main',
        source: source === 'live' ? 'live' : 'prompt',
        stopped: false,
        observationGranted: shared,
        controlGranted: shared,
        wholeDesktopGranted: shared,
        observationDenied: false,
        controlDenied: false,
        pending: null,
      };
      resetTurnState(observationState);
      observationState.epoch = turn.epoch;
      if (context) activeContext = context;
      publish('ready');
      return { status: 'ok', epoch: turn.epoch };
    },
    endTurn({ epoch, reason = 'agent_end' } = {}) {
      if (!turn) return { status: 'idle' };
      const currentEpoch = turn.epoch;
      if (epoch !== undefined && epoch !== currentEpoch &&
          reason !== 'session_switch' && reason !== 'session_shutdown') return { status: 'stale' };
      turn.stopped = true;
      if (turn.pending) {
        try { turn.pending.controller.abort(new Error('turn ended')); } catch { /* ignore */ }
      }
      turn = null;
      invalidateAllObservationState(observationState);
      void closeBackend();
      publish(closed ? 'off' : 'ready');
      return { status: 'ok' };
    },
    cancel({ id, epoch } = {}) {
      if (!turn || turn.stopped) return false;
      if (epoch !== undefined && epoch !== turn.epoch) return false;
      if (!turn.pending) return false;
      if (id !== undefined && turn.pending.id !== id) return false;
      try { turn.pending.controller.abort(new Error('cancelled')); } catch { /* ignore */ }
      return true;
    },
    async stop(diagnostic = 'Computer Use was stopped for this turn.') {
      if (turn) {
        turn.stopped = true;
        turn.observationGranted = false;
        turn.controlGranted = false;
        turn.wholeDesktopGranted = false;
        if (turn.pending) {
          try { turn.pending.controller.abort(new Error('stopped')); } catch { /* ignore */ }
        }
      }
      revokeSharedConsent();
      invalidateAllObservationState(observationState);
      await closeBackend();
      publish('stopped', null, diagnostic);
      return { status: 'stopped' };
    },
    async release(reason = 'released') {
      if (closed) return { status: 'closed' };
      if (turn) {
        turn.stopped = true;
        turn.observationGranted = false;
        turn.controlGranted = false;
        turn.wholeDesktopGranted = false;
        if (turn.pending) {
          try { turn.pending.controller.abort(new Error(reason)); } catch { /* ignore */ }
        }
      }
      invalidateAllObservationState(observationState);
      await closeBackend();
      publish('stopped', null, 'Computer Use was released for this turn.');
      return { status: 'stopped' };
    },
    async execute({ callId, epoch, sessionId, action, params, signal, context } = {}) {
      if (closed) return refusalResult('Linux Computer Use is closed.');
      if (typeof validateContext === 'function') {
        let allowed = false;
        try { allowed = validateContext(context) === true; } catch { allowed = false; }
        if (!allowed) return refusalResult('Linux Computer Use requires an interactive OMP terminal session with UI confirmation and status controls.');
      }
      if (context?.agentKind !== undefined && context.agentKind !== 'main') {
        return refusalResult('Linux Computer Use is available only to the main agent.');
      }
      if (!turn) return refusalResult('No active user turn. Send a prompt first.');
      if (turn.stopped) return refusalResult(STOPPED_MESSAGE);
      if (epoch !== undefined && epoch !== turn.epoch) return refusalResult('Stale computer-use request from a previous turn.');
      if (sessionId && turn.sessionId && sessionId !== turn.sessionId) {
        return refusalResult('This computer-use request belongs to a different chat session.');
      }
      if (turn.pending) return refusalResult('Another computer-use action is already running.');
      const isAnnotation = action === 'annotate_screen';
      let normalized;
      if (isAnnotation) {
        const validation = validateAnnotationParams(params);
        if (!validation.ok) return refusalResult(validation.error);
        normalized = validation.params;
      } else {
        const validation = validateToolParams(params);
        if (!validation.ok) return refusalResult(validation.error);
        normalized = validation.params;
        if (action !== undefined && action !== normalized.action) return refusalResult('The computer-use action changed before dispatch.');
        if (!isObservationAction(normalized.action) && !isMutationAction(normalized.action)) return refusalResult('Unknown computer-use action.');
      }
      const controller = new AbortController();
      const call = {
        id: typeof callId === 'string' ? callId.slice(0, 128) : '',
        epoch: turn.epoch,
        sessionId: sessionId || turn.sessionId,
        action: isAnnotation ? 'annotate_screen' : normalized.action,
        params: normalized,
        signal,
        context: context || activeContext,
        turn,
        controller,
        phase: 'start',
        dispatched: false,
      };
      if (context) activeContext = context;
      const onAbort = () => {
        try { controller.abort(new Error('cancelled')); } catch { /* ignore */ }
      };
      if (signal?.aborted) return refusalResult('The computer-use request was cancelled.');
      signal?.addEventListener('abort', onAbort, { once: true });
      turn.pending = { id: call.id, controller, action: call.action, dispatched: false, call };
      try {
        if (isAnnotation) return await runAnnotation(call);
        if (isObservationAction(call.action)) return await runObservation(call);
        return await runMutation(call);
      } finally {
        signal?.removeEventListener('abort', onAbort);
        if (turn?.pending?.call === call) turn.pending = null;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      if (turn) {
        turn.stopped = true;
        if (turn.pending) {
          try { turn.pending.controller.abort(new Error('closed')); } catch { /* ignore */ }
        }
      }
      turn = null;
      invalidateAllObservationState(observationState);
      await closeBackend();
      publish('off', null, 'Computer Use is closed.');
    },
    status() {
      return {
        state: currentUiState,
        turnActive: Boolean(turn && !turn.stopped),
        observationGranted: Boolean(turn?.observationGranted),
        controlGranted: Boolean(turn?.controlGranted),
        backendActive: Boolean(backend),
      };
    },
    revokeConsent(diagnostic = 'Computer Use session permission was revoked.') {
      let changed = false;
      if (turn) {
        const had = Boolean(turn.pending || turn.observationGranted || turn.controlGranted ||
          turn.wholeDesktopGranted || turn.observationDenied || turn.controlDenied);
        if (had) {
          changed = true;
          turn.stopped = true;
          turn.observationGranted = false;
          turn.controlGranted = false;
          turn.wholeDesktopGranted = false;
          if (turn.pending) {
            try { turn.pending.controller.abort(new Error('session consent revoked')); } catch { /* ignore */ }
          }
          invalidateAllObservationState(observationState);
        }
      }
      revokeSharedConsent();
      if (backend) void closeBackend();
      if (changed) publish('stopped', null, diagnostic);
      return { status: changed ? 'stopped' : 'idle' };
    },
  };
}
