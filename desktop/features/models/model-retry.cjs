'use strict';
const { randomUUID } = require('node:crypto');
const selector = /^[\w][\w.-]{0,79}\/[\w][\w./-]{0,239}$/;
function parseExact(value) {
  if (typeof value !== 'string' || !selector.test(value) || value.split('/').some(s => !s || s === '.' || s === '..')) return null;
  const i = value.indexOf('/');
  return { provider: value.slice(0,i), id: value.slice(i+1) };
}
function modelRetries() {
  let pending;
  // Bind intent to the host-verified session rather than a renderer path or list handle.
  const key = (s,r) => JSON.stringify([s.cwd, s.mode, s.profile ?? null, r?.id, r?.path, r?.identity]);
  return {
    issue(s,r,from) {
      pending = { token: randomUUID(), scope: key(s,r), from };
      return { token: pending.token, from };
    },
    consume(s,r,choice) {
      const claim = pending; pending = undefined;
      const model = parseExact(choice?.model);
      if (!claim || claim.token !== choice?.token || claim.scope !== key(s,r) || !model || choice.model === claim.from)
        throw new Error('This model choice expired or is invalid. Retry opening the chat.');
      return { model, from: claim.from };
    },
    clear() { pending = undefined; },
  };
}
module.exports = { parseExact, modelRetries };
