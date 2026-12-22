const { MAX_IMAGES, MAX_IMAGE_BYTES, validatePngImages } = require('../../attachments/image-input.cjs');

const MAX_LINE = 256 * 1024;
const MAX_IMAGE_LINE = MAX_LINE + MAX_IMAGES * Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const MAX_PROMPT_CHARS = 10000;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function isImageRequest(frame) {
  if (!frame || typeof frame !== 'object' || frame.type !== 'request') return false;
  if (frame.method === 'invokeComposerSkill') return true;
  return ['send', 'enterPlan', 'steer'].includes(frame.method) &&
    Array.isArray(frame.args?.images) &&
    frame.args.images.length >= 1 &&
    frame.args.images.length <= MAX_IMAGES;
}

function validatePromptInput(text, images = []) {
  if (typeof text !== 'string') throw new Error('Enter a message or attach an image.');
  if (text.length > MAX_PROMPT_CHARS) throw new Error('Shorten your message to 10,000 characters.');
  const validated = validatePngImages(images === undefined ? [] : images) || [];
  if (!text.trim() && validated.length === 0) throw new Error('Enter a message or attach an image.');
  return { text, images: validated };
}

// Retain incomplete byte ranges without repeatedly scanning or copying a PNG.
function sidebandReader(allowLargeFrame, accept) {
  let parts = [], size = 0;
  return chunk => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      size += part.length;
      if (size > MAX_IMAGE_LINE) parts.length = 0;
      else parts.push(part);
      if (newline === -1) return;
      let frame;
      if (size <= MAX_IMAGE_LINE) {
        try { frame = JSON.parse(utf8.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts, size))); }
        catch { /* Invalid frame; resume at the next newline. */ }
      }
      const allowed = frame && (size <= MAX_LINE || allowLargeFrame(frame));
      size = 0;
      parts = [];
      if (allowed) accept(frame);
      start = end + 1;
    }
  };
}

module.exports = { MAX_LINE, MAX_IMAGE_LINE, sidebandReader, isImageRequest, validatePromptInput };
