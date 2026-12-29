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
      resolve({ status: 'unavailable' });
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => perform(current, controller.signal)), timeout]);
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

// A normal foreground navigation can create a new workspace before that
// document's own catalog resolves. Only a main-process resolution of the
// exact destination storage/config roots may bridge that short startup gap.
// This seed is for the profile-wide grant's UI synchronization, never for
// the destination's getScope(), journal resolution, or writer admission.
function createAssistantScopeBootstrap(current, executable, destination, project, epoch, now = performance.now()) {
  const key = scopeKey(executable, destination);
  if (!key || current?.scopeKey !== key || current.executable !== executable || !Number.isSafeInteger(epoch)) return null;
  return { scope: { scopeKey: key, executable, version: current.version, profile: destination.profile,
    profileLabel: destination.profile.mode === 'named' ? destination.profile.name : 'Default', project },
    epoch, expiresAt: now + 15_000 };
}

function assistantBootstrapScope(seed, { epoch, granted, allowed, executable, version, now = performance.now() }) {
  if (!seed || !granted || !allowed || seed.epoch !== epoch || now >= seed.expiresAt ||
      (executable && executable !== seed.scope.executable) || (version && version !== seed.scope.version)) return null;
  return seed.scope;
}

module.exports = { scopeKey, revealWithinDeadline, createAssistantScopeBootstrap, assistantBootstrapScope };
