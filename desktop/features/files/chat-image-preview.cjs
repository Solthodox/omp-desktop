const path = require('node:path');
const { savedImage } = require('../attachments/image-input.cjs');
const { allowedPath } = require('./file-mentions.cjs');
const { readSnapshot, withProjectEntry } = require('./project-files.cjs');

const unavailable = { status: 'error', message: 'This project image is unavailable. Refresh the chat and try again.' };
const extensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function projectRelative(value) {
  if (typeof value !== 'string') return null;
  const relative = value.startsWith('./') ? value.slice(2) : value;
  if (!relative || relative.includes('#') || !allowedPath(relative) ||
      !extensions.has(path.posix.extname(relative).toLowerCase())) return null;
  return relative;
}

function createChatImagePreview(panels) {
  return async function previewChatImage(request) {
    const relative = projectRelative(request?.relative);
    if (!relative || typeof request?.handle !== 'string' || !request.handle) return unavailable;
    let result;
    try {
      result = await panels.inspect({ handle: request.handle }, { relative }, async selection =>
        withProjectEntry(selection.cwd, selection.relative, async (target, stat) => {
          if (!stat.isFile()) throw new Error('not a regular file');
          return readSnapshot(target, stat, true);
        }));
    } catch {
      return unavailable;
    }
    if (result?.status !== 'ready' || result.kind !== 'image' || typeof result.data !== 'string' ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(result.mime)) return unavailable;
    const validated = savedImage({ data: result.data, mimeType: result.mime });
    if (!validated) return unavailable;
    return { status: 'ready', mimeType: validated.mimeType, data: validated.data };
  };
}

module.exports = { createChatImagePreview };
