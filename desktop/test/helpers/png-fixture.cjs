const { createHash } = require('node:crypto');
const { crc32, deflateSync } = require('node:zlib');

// Distinct pixel rows put this PNG above OMP's inline-image threshold.

function blobSizedPng(seed = 'fixture row') {
  function chunk(type, data) {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const ihdr = Buffer.alloc(13); // 32 × 32, 8-bit grayscale
  ihdr.writeUInt32BE(32); ihdr.writeUInt32BE(32, 4); ihdr[8] = 8;
  const pixels = Buffer.alloc(33 * 32); // each row starts with filter byte zero
  for (let y = 0; y < 32; y++) createHash('sha256').update(`${seed} ${y}`).digest().copy(pixels, 33 * y + 1);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

module.exports = { blobSizedPng };
