const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function validatePngImages(images) {
  if (images === undefined) return undefined;
  if (!Array.isArray(images) || images.length > MAX_IMAGES) {
    throw new Error('Attach at most four PNG images.');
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

module.exports = { validatePngImages, MAX_IMAGES, MAX_IMAGE_BYTES };
