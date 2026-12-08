'use strict';

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/**
 * Read-only startup gate. `helper` must bootstrap in a disposable root and
 * call the installed OMP Settings.loadReadOnly API against the resolved scope.
 */
async function checkStartupEligibility({ executable, version, cwd, profile, env, helper } = {}) {
  const unknown = () => ({ status: 'unknown', setupVersion: null, requiredSteps: [], skip: false, modelAvailable: null });
  if (typeof executable !== 'string' || !executable.startsWith('/') || !VERSION.test(String(version)) ||
      typeof cwd !== 'string' || !cwd.startsWith('/') || !profile || typeof profile !== 'object' ||
      !env || typeof env !== 'object' || typeof helper !== 'function') return unknown();
  try {
    const read = await helper({ executable, version, cwd, profile, env, purpose: 'startup-eligibility' });
    if (!read || read.status !== 'ok' || !Number.isInteger(read.setupVersion) ||
        !Number.isInteger(read.currentSetupVersion) || typeof read.setupWizardEnabled !== 'boolean' ||
        typeof read.skipSetup !== 'boolean' || !(typeof read.modelAvailable === 'boolean' || read.modelAvailable === null) ||
        !Array.isArray(read.requiredSteps) || !read.requiredSteps.every(step => typeof step === 'string')) return unknown();
    const needsSetup = read.setupWizardEnabled && !read.skipSetup &&
      (read.setupVersion < read.currentSetupVersion || read.requiredSteps.length > 0);
    return {
      status: needsSetup ? 'setup' : 'ready',
      setupVersion: read.setupVersion,
      requiredSteps: read.requiredSteps,
      skip: read.skipSetup || !read.setupWizardEnabled,
      modelAvailable: read.modelAvailable,
      currentSetupVersion: read.currentSetupVersion,
    };
  } catch {
    return unknown();
  }
}

module.exports = { checkStartupEligibility };
