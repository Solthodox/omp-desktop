const { MAX_IMAGES, MAX_IMAGE_BYTES } = require('../../attachments/image-input.cjs');

const MAX_LINE = 256 * 1024;
const MAX_SKILL_LINE = MAX_LINE + MAX_IMAGES * Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const utf8 = new TextDecoder('utf-8', { fatal: true });

// Retain incomplete byte ranges without repeatedly scanning or copying a PNG.
function sidebandReader(isSkillFrame, accept) {
  let parts = [], size = 0;
  return chunk => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      size += part.length;
      if (size > MAX_SKILL_LINE) parts.length = 0;
      else parts.push(part);
      if (newline === -1) return;
      let frame;
      if (size <= MAX_SKILL_LINE) {
        try { frame = JSON.parse(utf8.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, size))); }
        catch { /* Invalid frame; resume at the next newline. */ }
      }
      const allowed = frame && (size <= MAX_LINE || isSkillFrame(frame));
      size = 0;
      parts = [];
      if (allowed) accept(frame);
      start = end + 1;
    }
  };
}

module.exports = { MAX_LINE, MAX_SKILL_LINE, sidebandReader };
