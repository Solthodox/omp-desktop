'use strict';
const { createHash } = require('node:crypto');
const { createSettingsHostAdapter } = require('../settings/settings-host.cjs');
const { resolveScope } = require('../sessions/catalog/omp-metadata.cjs');

async function inspectAutoresearch({ cwd, executable, version, profile, env, helper, request = {} }) {
  const keys = ['experimentId', 'runId', 'offset', 'experimentOffset'];
  if (Object.keys(request).some(key => !keys.includes(key)) || Object.values(request).some(value =>
    value !== undefined && (!Number.isSafeInteger(value) || value < 0)))
    return { status: 'refused', message: 'Invalid experiment selection.' };
  const resolved = await resolveScope({ cwd, profile, version, env });
  const token = createHash('sha256').update(JSON.stringify([cwd, resolved.profile, version, executable])).digest('hex');
  const adapter = createSettingsHostAdapter({ helper, resolveScope: async () => ({
    token, cwd, executable, version, profile: resolved.profile, agentDir: resolved.agentConfig.root,
    configFiles: [], readEnv: env, home: env.HOME,
  }) });
  return adapter.readAutoresearch(request);
}
module.exports = { inspectAutoresearch };
