'use strict';

const MODE_NAMES = Object.freeze(['plan','goal','vibe']);
const MAX_GOAL_BUDGET = 1_000_000_000;
const readyModes = new Set(['active','inactive']);
const goalModes = new Set(['active','paused','inactive']);
const goalText = value => typeof value === 'string' && value.length <= 10000 &&
  !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}]/u.test(value) ? value.trim() : '';
const budget = value => Number.isSafeInteger(value) && value > 0 && value <= MAX_GOAL_BUDGET;
const unavailable = () => ({status:'unavailable'});
const stale = () => ({status:'stale'});

function modeChoice(name, params) {
  if (!MODE_NAMES.includes(name) || !params || typeof params !== 'object' || Array.isArray(params)) return null;
  const { operation } = params;
  if (name === 'goal' && operation === 'enter') {
    const objective = goalText(params.objective);
    return objective && budget(params.tokenBudget) && Object.keys(params).every(k=>['operation','objective','tokenBudget'].includes(k)) ?
      {operation,objective,tokenBudget:params.tokenBudget} : null;
  }
  const offered = name === 'goal' ? ['pause','resume','drop'] : ['enter','exit'];
  return offered.includes(operation) && Object.keys(params).length === 1 ? {operation} : null;
}
function projectVibeWorkers(screens) {
  if (!Array.isArray(screens) || screens.length > 256) return null;
  let live = 0, active = 0, pending = 0;
  for (const row of screens) {
    if (!row || !['starting','running','idle','dead'].includes(row.state) || !Number.isSafeInteger(row.queued) || row.queued < 0 ||
        row.queued > 1_000_000) return null;
    if (row.state !== 'dead') live++;
    if (row.state === 'starting' || row.state === 'running') active++;
    pending += row.queued;
  }
  return {live,active,pending};
}
function projectModeState(state, nativeGoal, workers) {
  const plan=state?.plan?.status, vibe=state?.vibe?.status, goal=state?.goal?.status, loop=state?.loop?.status;
  if (!readyModes.has(plan) || !readyModes.has(vibe) || !goalModes.has(goal) ||
      !goalModes.has(loop)) return unavailable();
  if ([plan==='active',vibe==='active',goal!=='inactive'].filter(Boolean).length>1) return unavailable();
  const mode=plan==='active'?'plan':vibe==='active'?'vibe':goal!=='inactive'?'goal':'tools';
  const result={status:'ready',mode,modes:{plan,vibe,goal,loop}};
  if(goal!=='inactive') {
    const objective=goalText(state.goal.objective);
    const tokenBudget=state.goal.tokenBudget;
    if (!objective || (tokenBudget !== undefined && !budget(tokenBudget))) return unavailable();
    const details={objective,status:goal,...(tokenBudget!==undefined&&{tokenBudget})};
    // Only attach counters freshly read from the exact native goal, never cached
    // telemetry from a previous session, and never leak a goal or journal ID.
    if(nativeGoal?.objective===objective && nativeGoal?.tokenBudget===tokenBudget) {
      if(Number.isSafeInteger(nativeGoal.tokensUsed)&&nativeGoal.tokensUsed>=0) details.tokensUsed=nativeGoal.tokensUsed;
      if(Number.isFinite(nativeGoal.timeUsedSeconds)&&nativeGoal.timeUsedSeconds>=0) details.timeUsedSeconds=Math.round(nativeGoal.timeUsedSeconds);
    }
    result.goal=details;
  }
  if(vibe==='active' && workers && ['live','active','pending'].every(k=>Number.isSafeInteger(workers[k])&&workers[k]>=0) &&
      workers.active<=workers.live && workers.live<=256 && workers.pending<=256_000_000)
    result.workers={live:workers.live,active:workers.active,pending:workers.pending};
  return result;
}
function checkedModeResult(value) {
  if (!['ready','changed'].includes(value?.status)) {
    const status=['busy','refused','stale','unsupported','unfiled','unavailable','unconfirmed','conflict','disabled','local_only'].includes(value?.status)?value.status:'unavailable';
    return {status,...(typeof value?.message==='string' && {message:value.message.replace(/[\p{C}\u2028\u2029]/gu,' ').slice(0,200)})};
  }
  const projected=projectModeState({
    plan:{status:value.modes?.plan},vibe:{status:value.modes?.vibe},
    goal:{status:value.modes?.goal,objective:value.goal?.objective,tokenBudget:value.goal?.tokenBudget},
    loop:{status:value.modes?.loop},
  },value.goal,value.workers);
  return projected.status==='ready' && projected.mode===value.mode ? {...projected,status:value.status} : unavailable();
}
// Compare the native mode and goal identity/parameters; telemetry changes do
// not justify replacing an approved objective with a different one.
function modeFingerprint(value) {
  if (value?.status !== 'ready') return null;
  return JSON.stringify([value.mode,value.modes,value.goal?.objective,value.goal?.tokenBudget]);
}
function allowedTransition(before,name,choice) {
  if (before?.status!=='ready' || before.modes.loop!=='inactive') return {status:'busy',message:'Wait for the native loop to be fully exited.'};
  const action=choice.operation;
  if (name==='vibe' && action==='exit' && before.modes.vibe==='active') {
    if (!before.workers) return {status:'unavailable',message:'Could not verify the Vibe workers.'};
    if (before.workers.active || before.workers.pending) return {status:'busy',message:'Wait for Vibe workers and their queued work to settle. Exit stops persistent worker sessions.'};
    // Installed OMP 19.6.1 atomically rewrites the journal on Vibe exit.
    // The existing connected-writer identity fence intentionally rejects a
    // replacement inode; don't perform this mutation without a proof-bound
    // native same-session rebind. Keep the local UI available instead.
    return {status:'local_only',message:'Exit Vibe locally, then reopen the saved chat. Native exit rewrites the journal and ends persistent workers.'};
  }
  if(name==='goal') {
    if (action==='enter' && before.modes.goal!=='inactive') return {status:'conflict',message:'A goal already exists; explicitly drop it first.'};
    if (action==='resume' && (!before.goal || !budget(before.goal.tokenBudget))) return {status:'refused',message:'The existing goal needs a positive token budget before remote resume.'};
  }
  if (action==='enter' && before.mode!=='tools' && before.mode!==name)
    return {status:'conflict',message:'Exit the existing mode first.'};
  return null;
}
// Check the real mode at the native prompt admission point; renderer/host
// mode events can lag behind a local mode transition. Loop is also persistent.
function allowsAssistantPrompt(state,expectedMode) {
  return ['tools','plan'].includes(expectedMode) &&
    state?.plan?.status===(expectedMode==='plan'?'active':'inactive') &&
    state?.goal?.status==='inactive' && state?.vibe?.status==='inactive' &&
    state?.loop?.status==='inactive';
}
function matchesTransition(after,name,choice) {
  if(after?.status!=='ready') return false;
  const action=choice.operation;
  if(name!=='goal') return after.modes[name]===(action==='enter'?'active':'inactive');
  if(action==='enter') return after.modes.goal==='active' && after.goal?.objective===choice.objective && after.goal?.tokenBudget===choice.tokenBudget;
  return after.modes.goal===({pause:'paused',resume:'active',drop:'inactive'})[action];
}

module.exports={MODE_NAMES,modeChoice,projectVibeWorkers,projectModeState,checkedModeResult,modeFingerprint,
  allowedTransition,matchesTransition,allowsAssistantPrompt,unavailable,stale};
