const { crc32 } = require('node:zlib');

const MAX_IMAGES = 16;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function validatePngImages(images) {
  if (images === undefined) return undefined;
  if (!Array.isArray(images) || images.length > MAX_IMAGES) {
    throw new Error(`Attach at most ${MAX_IMAGES} PNG images.`);
  }
  return images.map(image => {
    if (!image || image.type !== 'image' || image.mimeType !== 'image/png' ||
        typeof image.data !== 'string' || !image.data ||
        image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !BASE64.test(image.data)) {
      throw new Error('Choose a valid PNG (maximum 8 MiB and 16 megapixels).');
    }
    const bytes = Buffer.from(image.data, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES || bytes.length < 24 ||
        bytes.toString('base64') !== image.data || !bytes.subarray(0, 8).equals(PNG) ||
        bytes.toString('ascii', 12, 16) !== 'IHDR' ||
        !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20) ||
        bytes.readUInt32BE(16) * bytes.readUInt32BE(20) > 16 * 1024 * 1024) {
      throw new Error('Choose a valid PNG (maximum 8 MiB and 16 megapixels).');
    }
    return { type: 'image', mimeType: 'image/png', data: image.data };
  });
}

// Saved attachments can be blob references, partial payloads or omitted data.
// Check chunk boundaries and checksums before advertising IHDR dimensions.
function savedPng({ data, mimeType }) {
  if (mimeType !== 'image/png' || typeof data !== 'string' || data.length < 60 ||
      data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 !== 0) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length < 45 || bytes.length > MAX_IMAGE_BYTES || !bytes.subarray(0, 8).equals(PNG) ||
      bytes.readUInt32BE(8) !== 13 || bytes.readUInt32BE(12) !== 0x49484452 ||
      bytes.toString('base64') !== data) return;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > 16 * 1024 * 1024) return;
  let hasData = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos), end = pos + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) return;
    const type = bytes.readUInt32BE(pos + 4);
    pos = end + 4;
    if (type === 0x49444154 && size) hasData = true; // IDAT
    if (type === 0x49454e44) { // IEND
      if (hasData && size === 0 && pos === bytes.length) return { mimeType, data, width, height };
      return;
    }
  }
}

// OMP image-generation tools may return PNG, JPEG, or WebP. Accept only
// canonical bounded raster payloads with signatures matching their MIME type.
function savedImage({ data, mimeType }) {
  if (mimeType === 'image/png') return savedPng({ data, mimeType });
  if (!['image/jpeg', 'image/webp'].includes(mimeType) || typeof data !== 'string' ||
      data.length < 16 || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 !== 0 ||
      !BASE64.test(data)) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length < 12 || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== data) return;
  if (mimeType === 'image/jpeg' && (bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9)) return;
  if (mimeType === 'image/webp' && (bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) + 8 !== bytes.length)) return;
  return { mimeType, data };
}

module.exports = { validatePngImages, savedPng, savedImage, MAX_IMAGES, MAX_IMAGE_BYTES };
