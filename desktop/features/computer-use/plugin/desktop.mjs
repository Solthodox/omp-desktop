/**
 * Desktop entry for Linux Computer Use.
 *
 * This module is injected with `--extension` only by OMP Desktop's main host.
 * It never spawns the helper itself: validated tool calls travel over the
 * dedicated pipes (fd 5 host → child, fd 6 child → host) to the host's bounded
 * controller. A missing pipe or host disables this writer without breaking
 * ordinary chat.
 */
import fs from 'node:fs';
import { registerScreenAnnotations } from './annotation.mjs';
import { registerComputerUse, errorResult, refusalResult } from './tool.mjs';

const MAX_IN = 8 * 1024 * 1024;
const MAX_OUT = 64 * 1024;
const PROTOCOL_VERSION = 1;

function pipesAvailable() {
  try {
    fs.fstatSync(5);
    fs.fstatSync(6);
    return true;
  } catch {
    return false;
  }
}

export default function registerDesktopComputerUse(pi) {
  if (!pipesAvailable()) return;

  let input;
  let closed = false;
  let failed = false;
  let failureMessage = '';
  let inbound = Buffer.alloc(0);
  const pending = new Map();

  const failAll = message => {
    if (failed) return;
    failed = true;
    failureMessage = message;
    inbound = Buffer.alloc(0);
    for (const entry of pending.values()) entry.finish(errorResult(message));
    pending.clear();
    try { input?.destroy(); } catch { /* ignore */ }
  };

  const writeFrame = frame => {
    if (closed || failed) throw new Error(failureMessage || 'The OMP Desktop computer-use pipe is closed.');
    const payload = Buffer.from(JSON.stringify(frame) + '\n', 'utf8');
    if (payload.length > MAX_OUT) throw new Error('The computer-use request exceeds 64 KiB.');
    let offset = 0;
    while (offset < payload.length) {
      const written = fs.writeSync(6, payload, offset, payload.length - offset);
      if (!written) throw new Error('The OMP Desktop computer-use pipe stopped accepting data.');
      offset += written;
    }
  };

  const handleLine = line => {
    if (Buffer.byteLength(line, 'utf8') > MAX_IN) {
      failAll('The OMP Desktop computer-use host sent an oversized reply.');
      return;
    }
    if (!line.trim()) return;
    let frame;
    try { frame = JSON.parse(line); }
    catch { failAll('The OMP Desktop computer-use host sent malformed JSON.'); return; }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      failAll('The OMP Desktop computer-use host sent an invalid frame.');
      return;
    }
    if (frame.type === 'ping') return;
    if (frame.type !== 'result' && frame.type !== 'refusal') {
      failAll('The OMP Desktop computer-use host sent an unsupported frame.');
      return;
    }
    if (typeof frame.id !== 'string' || frame.id.length > 256) {
      failAll('The OMP Desktop computer-use host sent an invalid call id.');
      return;
    }
    const entry = pending.get(frame.id);
    if (!entry) return; // A late reply for an aborted call is ignored.
    pending.delete(frame.id);
    if (frame.type === 'refusal') {
      entry.finish(refusalResult(typeof frame.message === 'string' ? frame.message : 'Computer use was refused by OMP Desktop.'));
      return;
    }
    const result = frame.result;
    if (!result || typeof result !== 'object' || !Array.isArray(result.content)) {
      entry.finish(errorResult('The OMP Desktop computer-use host sent an invalid tool result.'));
      return;
    }
    const content = [];
    let images = 0;
    for (const block of result.content.slice(0, 8)) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') content.push({ type: 'text', text: block.text.slice(0, 64 * 1024) });
      else if (block.type === 'image' && typeof block.data === 'string' && block.mimeType === 'image/png' && images < 1) {
        images += 1;
        content.push({ type: 'image', data: block.data, mimeType: 'image/png' });
      }
    }
    if (!content.length) {
      entry.finish(errorResult('The OMP Desktop computer-use host returned an empty result.'));
      return;
    }
    entry.finish({
      content,
      ...(result.isError === true && { isError: true }),
      ...(result.details && typeof result.details === 'object' && !Array.isArray(result.details) && { details: result.details }),
    });
  };

  try {
    input = fs.createReadStream(null, { fd: 5, autoClose: false });
    input.on('data', chunk => {
      if (failed || closed) return;
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;
      while (offset < next.length) {
        const newline = next.indexOf(0x0a, offset);
        if (newline === -1) {
          const rest = next.subarray(offset);
          if (inbound.length + rest.length > MAX_IN) {
            failAll('The OMP Desktop computer-use host sent an oversized reply.');
            return;
          }
          inbound = inbound.length ? Buffer.concat([inbound, rest]) : rest;
          break;
        }
        const part = next.subarray(offset, newline);
        if (inbound.length + part.length > MAX_IN) {
          failAll('The OMP Desktop computer-use host sent an oversized reply.');
          return;
        }
        const lineBuffer = inbound.length ? Buffer.concat([inbound, part]) : part;
        inbound = Buffer.alloc(0);
        offset = newline + 1;
        handleLine(lineBuffer.toString('utf8'));
        if (failed) return;
      }
    });
    input.on('error', () => failAll('The OMP Desktop computer-use host pipe failed.'));
    input.on('end', () => failAll('The OMP Desktop computer-use host pipe closed.'));
    input.on('close', () => failAll('The OMP Desktop computer-use host pipe closed.'));
  } catch {
    return;
  }

  const boundedString = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
  let annotationsRegistered = false;

  const transport = {
    liveDelegation: true,
    registerAnnotations(deps) {
      if (annotationsRegistered) return;
      annotationsRegistered = true;
      registerScreenAnnotations(pi, transport, deps);
    },
    ready(payload) {
      if (failed || closed) return;
      try {
        writeFrame({
          type: 'ready', version: PROTOCOL_VERSION,
          sessionId: boundedString(payload?.sessionId, 128),
          mode: boundedString(payload?.mode, 32),
        });
      } catch {
        failAll('The OMP Desktop computer-use host pipe failed during the handshake.');
      }
    },
    begin(payload) {
      if (failed || closed) return;
      try {
        writeFrame({
          type: 'begin',
          epoch: Number.isSafeInteger(payload?.epoch) ? payload.epoch : 0,
          sessionId: boundedString(payload?.sessionId, 128),
          mode: boundedString(payload?.mode, 32),
        });
      } catch {
        failAll('The OMP Desktop computer-use host pipe failed.');
      }
    },
    cancel(payload) {
      if (failed || closed) return;
      try {
        writeFrame({
          type: 'cancel',
          id: boundedString(payload?.id, 256),
          epoch: Number.isSafeInteger(payload?.epoch) ? payload.epoch : 0,
        });
      } catch { /* the pending call resolves as cancelled/failed */ }
    },
    end(payload) {
      if (failed || closed) return;
      try {
        writeFrame({
          type: 'end',
          epoch: Number.isSafeInteger(payload?.epoch) ? payload.epoch : 0,
          sessionId: boundedString(payload?.sessionId, 128),
          reason: boundedString(payload?.reason, 32) || 'end',
        });
      } catch { /* host closes with the writer */ }
    },
    call(payload) {
      if (failed || closed) {
        return Promise.resolve(errorResult(failureMessage || 'The OMP Desktop computer-use bridge is closed. Start a new connection.'));
      }
      const id = boundedString(payload?.id, 256);
      if (!id || pending.has(id)) return Promise.resolve(refusalResult('An identical computer-use call is already pending.'));
      const signal = payload?.signal;
      if (signal?.aborted) return Promise.resolve(refusalResult('The computer-use request was cancelled.'));
      return new Promise(resolve => {
        let settled = false;
        const entry = {
          onAbort: null,
          finish: result => {
            if (settled) return;
            settled = true;
            pending.delete(id);
            if (entry.onAbort && signal) signal.removeEventListener('abort', entry.onAbort);
            resolve(result);
          },
        };
        entry.onAbort = () => {
          if (settled) return;
          entry.finish(errorResult('The computer-use request was cancelled; if input was already sent its outcome is unknown.'));
          try {
            writeFrame({
              type: 'cancel', id,
              epoch: Number.isSafeInteger(payload?.epoch) ? payload.epoch : 0,
            });
          } catch { /* host will release on turn end or writer death */ }
        };
        if (signal) signal.addEventListener('abort', entry.onAbort, { once: true });
        pending.set(id, entry);
        try {
          writeFrame({
            type: 'call', id,
            epoch: Number.isSafeInteger(payload?.epoch) ? payload.epoch : 0,
            sessionId: boundedString(payload?.sessionId, 128),
            action: payload?.action,
            params: payload?.params,
          });
        } catch (error) {
          entry.finish(errorResult(error?.message || 'The OMP Desktop computer-use host pipe failed.'));
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      failAll('The OMP Desktop computer-use bridge closed.');
    },
  };

  registerComputerUse(pi, transport);
}
