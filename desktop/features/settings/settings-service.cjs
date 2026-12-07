'use strict';

const SCOPES = new Set(['global', 'project']);
const ROLE_ID = /^[a-z][a-z0-9_-]{0,63}$/;

function createSettingsService({ scope, bridge, coldRead, coldWrite }) {
  if (typeof scope !== 'function') throw new TypeError('A scope resolver is required.');
  let revision = 0;
  const current = async requested => {
    if (!SCOPES.has(requested)) throw new TypeError('Invalid settings scope.');
    const resolved = await scope();
    if (!resolved || typeof resolved.token !== 'string') throw new Error('Settings scope is unavailable.');
    return { ...resolved, requested, revision };
  };
  const exchange = async (fn, op, args) => {
    if (typeof fn !== 'function') return { status: 'unavailable' };
    const before = await current(args.scope);
    const result = await fn(op, { ...args, scope: before, scopeToken: before.token });
    const after = await current(args.scope);
    if (before.revision !== after.revision || before.token !== after.token) return { status: 'stale' };
    return result;
  };
  const invoke = async (op, args, mutation = false) => {
    const fn = bridge?.request ? (name, payload) => bridge.request(name, payload) :
      (mutation ? coldWrite : coldRead);
    const result = await exchange(fn, op, args);
    if (mutation && result?.status === 'saved') revision++;
    return result;
  };
  return Object.freeze({
    invalidate() { revision++; },
    listSettings({ scope: selected = 'global', query = '', section } = {}) {
      if (typeof query !== 'string' || query.length > 200) throw new TypeError('Invalid settings query.');
      return invoke('listSettings', { scope: selected, query, section });
    },
    applySetting({ scope: selected = 'global', token, edit } = {}) {
      if (typeof token !== 'string' || !edit || typeof edit !== 'object' || Array.isArray(edit)) throw new TypeError('Invalid setting edit.');
      return invoke('applySetting', { scope: selected, token, edit }, true);
    },
    roleChoices({ scope: selected = 'global', role, query = '' } = {}) {
      if (typeof role !== 'string' || !ROLE_ID.test(role) || typeof query !== 'string' || query.length > 200) throw new TypeError('Invalid role query.');
      return invoke('roleChoices', { scope: selected, role, query });
    },
    setRole({ scope: selected = 'global', role, selection } = {}) {
      if (typeof role !== 'string' || !ROLE_ID.test(role) || !selection || typeof selection !== 'object' || Array.isArray(selection)) throw new TypeError('Invalid role selection.');
      return invoke('setRole', { scope: selected, role, selection }, true);
    },
  });
}

module.exports = { createSettingsService };
