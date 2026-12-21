'use strict';

const { randomUUID } = require('node:crypto');
const MAX_REQUEST = 384 * 1024;
const MAX_REPLY = 8 * 1024;
const STATUSES = new Set(['ready', 'unavailable', 'unsupported', 'busy', 'stale', 'cancelled', 'error']);

function createScreenHost(child, isCurrent) {
  const input = child.stdio?.[7], output = child.stdio?.[8];
  let closed = !input || !output, active, blocked = false, pending = Buffer.alloc(0);
  function settle(result) {
    if (!active) return;
    const request = active;
    active = null;
    clearTimeout(request.timer);
    request.resolve(result);
  }
  function close() {
    if (closed) return;
    closed = true;
    settle({ status: 'unavailable' });
    input.destroy();
    output.destroy();
  }
  function write(frame) {
    try { blocked = !input.write(frame); }
    catch { close(); }
  }
  if (!closed) {
    input.on('drain', () => { blocked = false; });
    for (const stream of [input, output]) {
      stream.on('error', close);
      stream.on('close', close);
    }
    output.on('end', close);
    output.on('data', chunk => {
      for (let offset = 0; offset < chunk.length;) {
        const end = chunk.indexOf(10, offset);
        const next = end < 0 ? chunk.length : end;
        if (pending.length + next - offset > MAX_REPLY) return close();
        const part = chunk.subarray(offset, next);
        const line = pending.length ? Buffer.concat([pending, part]) : part;
        if (end < 0) { pending = line; return; }
        pending = Buffer.alloc(0);
        offset = end + 1;
        let result;
        try { result = JSON.parse(line.toString()); } catch { return close(); }
        if (!active || result?.id !== active.id || !STATUSES.has(result.status)) return close();
        if (!isCurrent(active.scope)) settle({ status: 'stale' });
        else if (active.cancelled) settle({ status: 'cancelled' });
        else settle({ status: result.status, ...(result.vision === true ? { vision: true } : {}),
          ...(typeof result.text === 'string' ? { text: result.text.slice(0, 600) } : {}) });
      }
    });
  }
  function request(op, scope, payload) {
    if (closed) return Promise.resolve({ status: 'unavailable' });
    if (active || blocked) return Promise.resolve({ status: 'busy' });
    if (!isCurrent(scope)) return Promise.resolve({ status: 'stale' });
    const id = randomUUID();
    const { sessionId, provider, modelId } = scope;
    const frame = Buffer.from(`${JSON.stringify({ id, op, sessionId, provider, modelId, ...payload })}\n`);
    if (frame.length > MAX_REQUEST) return Promise.resolve({ status: 'error' });
    return new Promise(resolve => {
      const timer = setTimeout(close, 13000);
      timer.unref?.();
      active = { id, resolve, timer, scope: { sessionId, provider, modelId } };
      write(frame);
    });
  }
  return {
    capabilities: scope => request('capabilities', scope),
    observe(scope, question, jpeg) {
      if (!Buffer.isBuffer(jpeg) || jpeg.length < 4 || jpeg.length > 256 * 1024 ||
          jpeg.readUInt16BE(0) !== 0xffd8 || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9 ||
          typeof question !== 'string' || !question.trim() || question.length > 500)
        return Promise.resolve({ status: 'error' });
      return request('observe', scope, { question, jpeg: jpeg.toString('base64') });
    },
    cancel() {
      if (!active || active.cancelled) return;
      active.cancelled = true;
      write(`${JSON.stringify({ id: active.id, op: 'cancel' })}\n`);
    },
    close,
  };
}

module.exports = { createScreenHost };
