const MAX_PHYSICAL = 1024 * 1024;
const MAX_LOGICAL = 64 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

class RpcFrameDecoder {
  constructor() {
    this.version = 1;
    this.frameLimit = MAX_PHYSICAL;
    this.maxLogical = MAX_LOGICAL;
    this.pending = null;
  }

  push(frame) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error('Invalid RPC object');
    if (frame.type !== 'rpc_chunk') {
      if (this.pending) throw new Error('Interrupted RPC chunk sequence');
      return frame;
    }
    if (this.version !== 2) throw new Error('Unexpected RPC chunk');
    const { chunkId, index, count, byteLength, data } = frame;
    if (typeof chunkId !== 'string' || !chunkId || chunkId.length > 128 ||
        !Number.isSafeInteger(index) || !Number.isSafeInteger(count) || !Number.isSafeInteger(byteLength) ||
        index < 0 || count < 2 || count > Math.ceil(this.maxLogical / CHUNK_BYTES) || index >= count ||
        byteLength < this.frameLimit || byteLength > this.maxLogical ||
        typeof data !== 'string' || !data || !BASE64.test(data)) throw new Error('Invalid RPC chunk metadata');
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length > CHUNK_BYTES || bytes.toString('base64') !== data) throw new Error('Invalid RPC chunk payload');
    if (!this.pending) {
      if (index !== 0) throw new Error('RPC chunk sequence did not start at zero');
      this.pending = { chunkId, count, byteLength, index: 0, total: 0, parts: [] };
    }
    const pending = this.pending;
    if (chunkId !== pending.chunkId || count !== pending.count || byteLength !== pending.byteLength ||
        index !== pending.index) throw new Error('RPC chunk sequence mismatch');
    pending.parts.push(bytes);
    pending.total += bytes.length;
    pending.index++;
    if (pending.total > byteLength) throw new Error('RPC chunk length exceeded');
    if (pending.index !== count) return null;
    if (pending.total !== byteLength) throw new Error('RPC chunk length mismatch');
    this.pending = null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(pending.parts, pending.total));
    const logical = JSON.parse(text);
    if (!logical || typeof logical !== 'object' || Array.isArray(logical) || logical.type === 'rpc_chunk') {
      throw new Error('Invalid RPC logical frame');
    }
    return logical;
  }
}

module.exports = { RpcFrameDecoder, MAX_PHYSICAL, MAX_LOGICAL };
