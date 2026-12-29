'use strict';

// Closed native controls. Neither an arbitrary slash command nor provider config
// is accepted here; the sender must bind this request to a verified live writer.
const NATIVE_CONTROLS = Object.freeze(['skillful', 'sampling', 'fast', 'ultrafast', 'slow']);
const REVIEWED_TIERS = Object.freeze(['fast', 'ultrafast', 'slow']);
const PARAMETERS = Object.freeze({ temperature: 'temperature', top_p: 'topP', top_k: 'topK' });
function samplingValue(parameter, value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
    (parameter !== 'top_p' || value <= 1) && (parameter !== 'top_k' || Number.isSafeInteger(value));
}
function controlChoice(name, params) {
  if (!NATIVE_CONTROLS.includes(name) || !params || typeof params !== 'object') return null;
  if (name !== 'sampling') return typeof params.enabled === 'boolean' ? { enabled: params.enabled } : null;
  if (!Object.hasOwn(PARAMETERS, params.parameter)) return null;
  if (params.reset === true && params.value === undefined) return { parameter: params.parameter, reset: true };
  if (params.reset === undefined && samplingValue(params.parameter, params.value)) return { parameter: params.parameter, value: params.value };
  return null;
}
const unavailable = () => ({ status: 'unavailable' });
const stale = () => ({ status: 'stale' });
function rootCurrent(ctx, session, scope) {
  return ctx?.agent?.kind === 'main' && session?.sessionManager && scope?.sessionId && scope?.sessionFile && scope?.cwd &&
    ctx.cwd === scope.cwd && session.sessionManager.getCwd?.() === scope.cwd &&
    ctx.sessionManager?.getSessionId?.() === scope.sessionId && ctx.sessionManager.getSessionFile?.() === scope.sessionFile &&
    session.sessionManager.getSessionId?.() === scope.sessionId && session.sessionManager.getSessionFile?.() === scope.sessionFile &&
    session.sessionId === scope.sessionId && session.sessionFile === scope.sessionFile;
}
function idle(ctx, session) {
  return ctx.isIdle?.() === true && !ctx.getPendingPlanReview?.() && !session.isStreaming && !session.isCompacting &&
    !session.isBackgroundCompacting && !session.isSessionTransitioning && session.queuedMessageCount === 0 && !session.wakeSources;
}
const bool = v => typeof v === 'boolean';
function readControl(name, session, readSkillful) {
  if (name === 'skillful') {
    const enabled = readSkillful?.(session.settings);
    return bool(enabled) ? { status:'ready',enabled } : unavailable();
  }
  if (name === 'sampling') {
    if (typeof session.sessionManager?.getSamplingOverrides !== 'function' || !session.agent) return unavailable();
    const chosen = session.sessionManager.getSamplingOverrides() || {};
    const numeric = (parameter, v) => samplingValue(parameter,v) ? v : null;
    return { status:'ready',effective:Object.fromEntries(Object.entries(PARAMETERS).map(([p,k])=>[p,numeric(p,session.agent[k])])),
      overrides:Object.fromEntries(Object.entries(PARAMETERS).map(([p,k])=>[p,numeric(p,chosen[k])])) };
  }
  if (name === 'slow') {
    const supported = session.isSlowModeSupported?.(), enabled=session.isSlowModeEnabled?.(), scope=session.getSlowModeScope?.();
    return bool(supported) && bool(enabled) && (!supported || ['session','global'].includes(scope)) ?
      {status:'ready',supported,enabled,...(supported && {scope})} : unavailable();
  }
  const fast = session.isFastModeEnabled?.(), ultra=session.isUltrafastModeEnabled?.(), active=session.isFastModeActive?.();
  if (!bool(fast) || !bool(ultra) || !bool(active)) return unavailable();
  return {status:'ready',scope:'session',enabled:name==='ultrafast'?ultra:fast&&!ultra,active:active&&(name==='ultrafast'?ultra:!ultra)};
}

async function runNativeControl({ctx, session, scope, request, getCurrent = () => ({ctx,session}), readSkillful}) {
  const {name,action,choice,expect,deadline}=request || {};
  if (!NATIVE_CONTROLS.includes(name) || !['inspect','run'].includes(action) || !Number.isSafeInteger(deadline) || deadline < Date.now() || deadline > Date.now()+20000)
    return stale();
  const current=()=>{
    const actual=getCurrent();
    return actual?.ctx===ctx && actual.session===session && rootCurrent(ctx,session,scope);
  };
  if (!current() || !idle(ctx,session)) return stale();
  const before=readControl(name,session,readSkillful);
  if (before.status!=='ready' || action==='inspect') return before;
  const selected=controlChoice(name,choice);
  if (!selected || Object.keys(choice).length!==Object.keys(selected).length || !Object.keys(selected).every(k=>selected[k]===choice[k])) return {status:'refused'};
  if (REVIEWED_TIERS.includes(name)) {
    // The host's human review identified one exact model and the real native
    // scope; do not let an in-flight model change turn Slow into a global edit.
    if (!expect || session.model?.provider!==expect.provider || session.model?.id!==expect.id || before.scope!==expect.scope)
      return stale();
    if (name==='slow' && !before.supported) return {status:'unsupported'};
  }
  if (!current() || Date.now()>deadline || !idle(ctx,session)) return stale();
  if (name==='skillful') {
    if (typeof session.setSkillful!=='function') return unavailable();
    await session.setSkillful(selected.enabled);
  } else if (name==='sampling') {
    if (typeof session.setSamplingOverride!=='function') return unavailable();
    await session.setSamplingOverride(PARAMETERS[selected.parameter],selected.reset?undefined:selected.value);
  } else {
    // A native no-op may be a valid off state, but never claim unavailable
    // tiers work. Fast off follows OMP and clears either priority/ultrafast;
    // Ultrafast off is a no-op unless this active model actually has it on.
    if (name==='fast' && typeof session.setFastMode!=='function' || name==='ultrafast' && typeof session.setUltrafastMode!=='function' ||
        name==='slow' && typeof session.setSlowMode!=='function') return unavailable();
    const applied=name==='fast' ? session.setFastMode(selected.enabled) :
      name==='ultrafast' ? (!selected.enabled&&!before.enabled || session.setUltrafastMode(selected.enabled)) : session.setSlowMode(selected.enabled);
    if (applied!==true) return {status:'unsupported'};
  }
  if (!current()) return stale();
  const after=readControl(name,session,readSkillful);
  if (after.status!=='ready' || (name==='sampling' ? after.overrides[selected.parameter] !== (selected.reset?null:selected.value) : after.enabled!==selected.enabled))
    return {status:'unconfirmed'};
  if (REVIEWED_TIERS.includes(name) && (session.model?.provider!==expect.provider || session.model?.id!==expect.id || before.scope!==after.scope))
    return {status:'unconfirmed'};
  return {...after,status:'changed'};
}
module.exports={NATIVE_CONTROLS,REVIEWED_TIERS,controlChoice,runNativeControl};
