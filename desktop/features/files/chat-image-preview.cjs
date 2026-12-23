const fs = require('node:fs/promises');
const os = require('node:os');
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

function tempImageName(destination) {
  if (typeof destination !== 'string' || !destination.startsWith('sandbox:/')) return null;
  const file = destination.slice('sandbox:'.length);
  const name = path.basename(file);
  // Match OMP's image-temp output, not arbitrary paths supplied by a reply.
  if (!/^omp-image-[a-f0-9]{1,16}\.(?:png|jpg|webp)$/u.test(name) ||
      file !== path.join(os.tmpdir(), name)) return null;
  return name;
}

function createChatImagePreview(panels) {
  return async function previewChatImage(request) {
    const tempName = tempImageName(request?.relative);
    const relative = tempName || projectRelative(request?.relative);
    if (!relative || typeof request?.handle !== 'string' || !request.handle) return unavailable;
    let result;
    try {
      result = await panels.inspect({ handle: request.handle }, { relative }, async selection =>
        withProjectEntry(tempName ? await fs.realpath(os.tmpdir()) : selection.cwd, selection.relative,
          async (target, stat) => {
            if (!stat.isFile() || (tempName && (stat.nlink !== 1 ||
                (process.getuid && stat.uid !== process.getuid())))) return unavailable;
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
