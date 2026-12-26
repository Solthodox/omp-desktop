'use strict';

const { createHash } = require('node:crypto');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

// Private: neither journal names nor CLI paths nor native event IDs are IPC parameters.
const digest = value => createHash('sha256').update(value).digest('hex');
function scopeKey(executable, scope) {
  const profile = scope?.profile;
  if (!path.isAbsolute(executable || '') || !path.isAbsolute(scope?.agentConfig?.root || '') ||
      !path.isAbsolute(scope?.root || '') || !(profile?.mode === 'default' || profile?.mode === 'named' && profile.name)) return '';
  // The session catalog resolver has already applied named profiles, XDG & relative storage overrides.
  return digest(JSON.stringify([executable, profile.mode, profile.name || '', scope.agentConfig.root, scope.root]));
}
const decisionTitle = Object.freeze({
  question: 'Answer a question', form: 'Review an input request', approval: 'Review a tool approval', plan: 'Review a plan',
});
const nativeId = s => typeof s === 'string' && s.length > 0 && s.length <= 512;
const states = Object.freeze({ running:'running', started:'running', pending:'waiting', queued:'waiting', completed:'succeeded',
  error:'failed', failed:'failed', cancelled:'cancelled', canceled:'cancelled', stopped:'cancelled', interrupted:'cancelled',
  aborted:'cancelled' });
const stateOf = s => Object.hasOwn(states,s) ? states[s] : 'unknown';
const terminal = s => ['succeeded','failed','cancelled'].includes(s);

// One projection per verified live writer identity. No polling, second subscription, IPC side effects,
// journal reads, prompt/transcript text or native permission answers.
function createWriterEvents(registry, ownerRef) {
  let seq = 0, currentTurn, plan, failedForm, active = true;
  const children = new Map();
  const upsert = (key, row) => active && registry.upsert(ownerRef, key, row);
  const remove = key => { if (active) registry.remove(ownerRef, key); };
  const decision = (source, id, title) => {
    if (!Object.hasOwn(decisionTitle, source) || !nativeId(id)) return;
    const key = source + ':' + digest(id);
    if (!upsert(key,{kind:'decision',source,state:'waiting',title:source === 'question' && title === 'Review confirmation' ? title : decisionTitle[source]})) return;
    return () => remove(key);
  };
  function roster(rows) {
    if (!active || !Array.isArray(rows)) return;
    const seen = new Set();
    for (const child of rows.slice(0,256)) {
      if (!nativeId(child?.token)) continue;
      const key = 'agent:' + digest(child.token);
      seen.add(key);
      const prior = children.get(key);
      const label = prior?.label || child.name || 'Agent ' + (++seq);
      const state = stateOf(typeof child.status === 'string' ? child.status.toLowerCase() : '');
      if (prior?.terminal && !terminal(state)) continue;
      children.set(key,{label,token:child.token,terminal:terminal(state)});
      upsert(key,{kind:terminal(state)?'outcome':'run',source:'agent',state,title:label});
    }
    // Full roster snapshots replace earlier native capability tokens. Don't leave a dead child actionable.
    for (const key of children.keys()) if (!seen.has(key)) {
      children.delete(key); remove(key);
    }
  }
  function turn(update) {
    if (!active || !update) return;
    if (update.kind === 'subagents') return roster(update.children);
    // Interactive owner projects phase from native agent events. Waiting here means model work, not a decision.
    if (update.kind === 'admitted' || update.kind === 'turn-active' ||
        update.kind === 'phase' && ['working','waiting','responding','reasoning'].includes(update.phase)) {
      if (!currentTurn) {
        currentTurn = 'turn:' + (++seq);
        upsert(currentTurn,{kind:'run',source:'chat',state:'running',title:'Chat turn'});
      }
    } else if (currentTurn && (update.kind === 'error' ||
      ['result','settled'].includes(update.kind) && update.settled === true)) {
      if (update.invoked === false) remove(currentTurn);
      else {
        const state = update.kind === 'error' ? 'failed' : stateOf(update.status);
        upsert(currentTurn,{kind:'outcome',source:'chat',state,title:'Chat turn'});
      }
      currentTurn = undefined;
    }
  }
  function review(reviewId) {
    if (!nativeId(reviewId) || plan?.id === reviewId) return;
    const close = decision('plan',reviewId);
    if (close) { plan?.close(); plan = {id:reviewId, close}; }
  }
  function resolveReview(reviewId) {
    if (!nativeId(reviewId)) return;
    remove('plan:' + digest(reviewId));
    if (plan?.id === reviewId) plan = undefined;
  }
  function formDelivery(update) {
    if (!nativeId(update?.id)) return;
    if (failedForm && (!update.active || update.state !== 'failed' || failedForm.id !== update.id)) {
      if (failedForm.id === update.id || update.active) { failedForm.close?.(); failedForm = undefined; }
    }
    if (update.active && update.state === 'failed' && !failedForm)
      failedForm = { id:update.id, close:decision('form', 'recovery:' + (++seq)) };
  }
  function close() { if (active) { active = false; children.clear(); plan = undefined; registry.retire(ownerRef); } }
  return {turn,roster,decision,review,resolveReview,formDelivery,childToken:key => children.get(key)?.token,close};
}
// A retained writer may have a slow or unreadable network journal. Bound the whole
// navigation, not each independent await. Expire the guard before settling; late
// verification cannot authorize activation, and late load cannot steal foreground.
async function revealWithinDeadline(perform, timeoutMs = 6000) {
  const controller = new AbortController(), deadline = performance.now() + timeoutMs;
  const current = () => !controller.signal.aborted && performance.now() < deadline;
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({status:'unavailable'});
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => perform(current, controller.signal)), timeout]);
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

module.exports = { createWriterEvents, scopeKey, revealWithinDeadline };
