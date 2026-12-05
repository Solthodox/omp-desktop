const assert = require('node:assert/strict');
const { test } = require('node:test');
const { RpcFrameDecoder, MAX_PHYSICAL, MAX_LOGICAL } = require('../rpc-frame.cjs');

function frames(value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value));
  const count = Math.ceil(bytes.length / (256 * 1024));
  return Array.from({ length: count }, (_, index) => ({
    type: 'rpc_chunk', chunkId: 'test-chunk', index, count, byteLength: bytes.length,
    data: bytes.subarray(index * 256 * 1024, (index + 1) * 256 * 1024).toString('base64'),
  }));
}

test('v2 reassembles a large logical frame without dropping text or duplicating updates', () => {
  const logical = { type: 'message_end', messageId: 'm1',
    message: { role: 'assistant', content: [{ type: 'text', text: `START${'a'.repeat(1200000)}END` }] } };
  const decoder = new RpcFrameDecoder();
  decoder.version = 2;
  const chunks = frames(logical);
  assert.ok(chunks.length > 2);
  for (const chunk of chunks) assert.ok(Buffer.byteLength(JSON.stringify(chunk)) + 1 <= MAX_PHYSICAL);
  for (const chunk of chunks.slice(0, -1)) assert.equal(decoder.push(chunk), null);
  assert.deepEqual(decoder.push(chunks.at(-1)), logical);
  assert.deepEqual(decoder.push({ type: 'session_settled' }), { type: 'session_settled' });
});

test('v1 rejects chunks, v2 rejects interrupted, reordered and mismatched sequences', () => {
  const chunks = frames({ type: 'response', text: 'b'.repeat(MAX_PHYSICAL) });
  const decoder = new RpcFrameDecoder();
  assert.throws(() => decoder.push(chunks[0]), /Unexpected RPC chunk/);
  decoder.version = 2;
  assert.throws(() => decoder.push(chunks[1]), /start at zero/);
  decoder.push(chunks[0]);
  assert.throws(() => decoder.push({ type: 'notice' }), /Interrupted/);
  assert.throws(() => decoder.push({ ...chunks[1], chunkId: 'other' }), /mismatch/);
  assert.throws(() => decoder.push({ ...chunks[1], index: 0 }), /mismatch/);
});

test('v2 enforces advertised size, canonical base64, byte count and strict UTF-8', () => {
  const decoder = new RpcFrameDecoder();
  decoder.version = 2;
  const chunks = frames({ type: 'response', text: 'c'.repeat(MAX_PHYSICAL) });
  for (const bad of [
    { ...chunks[0], count: 0 }, { ...chunks[0], byteLength: MAX_LOGICAL + 1 },
    { ...chunks[0], index: 0.5 }, { ...chunks[0], data: '$$' },
    { ...chunks[0], data: 'YQ===' },
  ]) assert.throws(() => new RpcFrameDecoderWithV2().push(bad));
  decoder.maxLogical = MAX_PHYSICAL;
  assert.throws(() => decoder.push(chunks[0]), /metadata/);
  const short = frames(Buffer.from('{"type":"notice","text":"' + 'd'.repeat(MAX_PHYSICAL) + '"}'));
  const len = short[0].byteLength + 1;
  const mismatch = new RpcFrameDecoderWithV2();
  for (const part of short.slice(0, -1)) mismatch.push({ ...part, byteLength: len });
  assert.throws(() => mismatch.push({ ...short.at(-1), byteLength: len }), /length mismatch/);
  const invalid = frames(Buffer.concat([Buffer.from(' '.repeat(MAX_PHYSICAL)), Buffer.from([0xff])]));
  const utf = new RpcFrameDecoderWithV2();
  for (const part of invalid.slice(0, -1)) utf.push(part);
  assert.throws(() => utf.push(invalid.at(-1)), /encoded data is not valid|valid UTF-8|TypeError/i);
});

class RpcFrameDecoderWithV2 extends RpcFrameDecoder {
  constructor() { super(); this.version = 2; }
}
